// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for marketplace auto-confirm (#2802, follow-up of #2519):
// - ludy_finance.marketplace_connection.auto_confirm defaults to false and may only be changed by an
//   owner/admin in a sealed user context (blocked for members, viewers, cross-org owners, and worker/system
//   contexts via RLS and marketplace_connection_auto_confirm_guard);
// - ludy_finance.marketplace_connection_file.ingested_by_system defaults to false and may only be set true
//   by the system context (via marketplace_connection_file_insert_guard), blocking user-forged provenance;
// - kernel.extraction.statement_state rejects system actors unless called from finance.marketplace.confirm
//   in the same transaction (even on an eligible marketplace_orders file), and unconditionally rejects
//   bank_statement, marketplace_income, and rejected state transitions for non-user actors;
// - finance.marketplace.confirm as system actor fails closed when auto_confirm is false, no prior
//   human-confirmed import matches BOTH platform and profileVersion (nor can forged audit rows bypass
//   the imported extraction + channel_order proof), version > 1 (re-read), the file lacks
//   ingested_by_system = true, the connection is inactive, or the file belongs to another org.
// Self-contained under apps/kernel/test/invariant/ (AGENTS.md Protected paths).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './fixtures/context-token.ts';
import {
  auditRoleFunctionExecute,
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

const SYSTEM = { type: 'system' as const, component: 'finance.marketplace' };

const DEFINERS: ReadonlyArray<{ sig: string; roles: readonly string[]; secdef: boolean }> = [
  { sig: 'ludy_finance.marketplace_connection_auto_confirm_guard()', roles: [], secdef: true },
  { sig: 'ludy_finance.marketplace_connection_file_insert_guard()', roles: [], secdef: true },
  { sig: 'ludy_kernel.extraction_provenance_guard()', roles: [], secdef: true },
  { sig: 'ludy_kernel.tenant_marketplace_profiles_guard()', roles: [], secdef: false },
  { sig: 'ludy_kernel.audit_event_marketplace_confirm()', roles: [], secdef: true },
];

suite('marketplace auto-confirm security invariants (#2802)', () => {
  const dbName = `ludy_test_mkt_auto_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inUserTx<T>(userId: string, orgId: string, fn: (c: pg.PoolClient) => Promise<T>, commit = false): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, userId, orgId);
      const res = await fn(client);
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return res;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function inSystemTx<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await workerPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      const res = await fn(client);
      await client.query('ROLLBACK');
      return res;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function seedOrg(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const person = async (role: string) =>
      (await upsertIdentity(db, {
        issuer: 'mkt-auto-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@mkt-auto-inv.test`,
        name: `${role} ${tag}`,
      })) as string;
    const [owner, admin, member, viewer] = await Promise.all([
      person('owner'),
      person('admin'),
      person('member'),
      person('viewer'),
    ]);
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      );
    });
    const entityId = await withAdmin(async (c) =>
      String((await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id),
    );
    return { orgId, entityId, owner, admin, member, viewer };
  }

  async function seedConnection(
    org: { orgId: string; entityId: string; owner: string },
    platform: 'shopee' | 'tiktok_shop' | 'lazada',
    provider = `marketplace_${platform}`,
  ): Promise<{ connectionId: string; channelConnectionId: string }> {
    return withAdmin(async (c) => {
      const channelId = randomUUID();
      const connId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
        [org.orgId, channelId, provider, `ext-${connId.slice(0, 8)}`, `${platform} ${connId.slice(0, 6)}`, org.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.marketplace_connection (org_id, id, legal_entity_id, channel_connection_id, provider, platform, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [org.orgId, connId, org.entityId, channelId, provider, platform, org.owner],
      );
      return { connectionId: connId, channelConnectionId: channelId };
    });
  }

  async function stageFile(
    org: { orgId: string; entityId: string; owner: string },
    opts: {
      kind: 'marketplace_orders' | 'bank_statement' | 'marketplace_income';
      platform?: 'shopee' | 'tiktok_shop' | 'lazada';
      profileVersion?: string;
      connectionId?: string;
      ingestedBySystem?: boolean;
      orderNo?: string;
    },
  ): Promise<string> {
    const content = new TextEncoder().encode(`${opts.kind}:${opts.platform ?? ''}:${opts.profileVersion ?? ''}:${randomUUID()}`);
    const sha = sha256Hex(content);
    const storageKey = `org/${org.orgId}/${sha}`;
    const generation = `content:${sha}`;
    let fileId: string;
    if (opts.connectionId && opts.ingestedBySystem !== false) {
      const ingested = await workerRt.execute<{ fileId: string }>(
        'finance.marketplace_connection.ingest_page',
        {
          marketplaceConnectionId: opts.connectionId,
          filename: `${opts.kind}.csv`,
          contentType: 'text/csv',
          sizeBytes: content.byteLength,
          sha256: sha,
          storageKey,
          generation,
        },
        { actor: SYSTEM, orgId: org.orgId },
      );
      fileId = ingested.fileId;
    } else {
      const ingested = await rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `${opts.kind}.csv`,
          contentType: 'text/csv',
          sizeBytes: content.byteLength,
          sha256: sha,
          storageKey,
          generation,
          source: 'upload',
          legalEntityId: org.entityId,
        },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
      fileId = ingested.fileId;
      if (opts.connectionId) {
        // Explicit user-created link without system provenance (ingested_by_system = false).
        await inUserTx(
          org.owner,
          org.orgId,
          (c) =>
            c.query(
              `INSERT INTO ludy_finance.marketplace_connection_file (org_id, marketplace_connection_id, file_id)
               VALUES ($1, $2, $3)`,
              [org.orgId, opts.connectionId, fileId],
            ),
          true,
        );
      }
    }
    const platform = opts.platform ?? 'tiktok_shop';
    const profileVersion = opts.profileVersion ?? '1';
    const orderNo = opts.orderNo ?? `INV-${randomUUID().slice(0, 8)}`;
    const result =
      opts.kind === 'marketplace_orders'
        ? {
            kind: 'marketplace_orders',
            summary: {
              state: 'staged',
              platform,
              profileVersion,
              profileConfirmed: false,
              filename: `${opts.kind}.csv`,
              orders: 1,
              lines: 1,
              from: '2026-11-10',
              to: '2026-11-10',
              stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
              unknownStatuses: [],
              ignoredRows: 0,
            },
            lines: [
              {
                rowNo: 2,
                orderNo,
                lineKey: `${orderNo}-1`,
                orderedAt: '2026-11-10',
                shippedAt: null,
                deliveredAt: null,
                stage: 'placed',
                statusLabel: null,
                sku: 'SKU-INV',
                itemName: 'Áo thử',
                quantity: '1',
                unitPrice: '100000',
                amount: '100000',
              },
            ],
          }
        : opts.kind === 'bank_statement'
          ? { kind: 'bank_statement', summary: { state: 'staged', bankAccount: '1121' }, lines: [] }
          : {
              kind: 'marketplace_income',
              summary: {
                state: 'staged',
                platform,
                profileVersion,
                profileConfirmed: false,
                filename: 'income.csv',
                lines: 0,
                from: null,
                to: null,
                net: '0',
              },
              lines: [],
            };
    await workerRt.execute(
      'kernel.extraction.record',
      { fileId, method: 'unsupported', status: 'done', result, checks: [], error: null, proposal: null, statement: true },
      { actor: SYSTEM, orgId: org.orgId },
    );
    return fileId;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('locks down marketplace_connection.auto_confirm and file provenance at SQL level (triggers + EXECUTE matrix + RLS)', async () => {
    await withAdmin(async (c) => {
      for (const def of DEFINERS) {
        const meta = await c.query<{ secdef: boolean; config: string[] | null; acl: string | null }>(
          `SELECT prosecdef AS secdef, proconfig AS config, pg_catalog.array_to_string(proacl, ',') AS acl
           FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure`,
          [def.sig],
        );
        expect(meta.rows[0]?.secdef, def.sig).toBe(def.secdef);
        expect(meta.rows[0]?.config, def.sig).toEqual(['search_path=pg_catalog, pg_temp']);
        expect(meta.rows[0]?.acl ?? '', def.sig).not.toMatch(/(^|[{,])=X\//);
        const matrix = await auditRoleFunctionExecute(c, dbIds, def.sig, def.roles, 'non_system');
        expect(matrix.rows.filter((r) => r.ok !== r.expected), def.sig).toEqual([]);
      }
    });

    const o1 = await seedOrg('o1');
    const o2 = await seedOrg('o2');
    const conn = await seedConnection(o1, 'tiktok_shop');

    const initial = await withAdmin(async (c) =>
      (await c.query<{ auto_confirm: boolean }>('SELECT auto_confirm FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [o1.orgId, conn.connectionId])).rows[0],
    );
    expect(initial?.auto_confirm).toBe(false);

    // Members and viewers are hidden from updates by marketplace_connection_update RLS (rowCount === 0) and leave auto_confirm false.
    for (const actor of [o1.member, o1.viewer]) {
      await inUserTx(actor, o1.orgId, async (c) => {
        const res = await c.query('UPDATE ludy_finance.marketplace_connection SET auto_confirm = true WHERE org_id = $1 AND id = $2', [o1.orgId, conn.connectionId]);
        expect(res.rowCount).toBe(0);
      });
    }

    // Wrong-org owner sees 0 rows via RLS.
    await inUserTx(o2.owner, o2.orgId, async (c) => {
      const res = await c.query('UPDATE ludy_finance.marketplace_connection SET auto_confirm = true WHERE org_id = $1 AND id = $2', [o1.orgId, conn.connectionId]);
      expect(res.rowCount).toBe(0);
    });

    const stillFalse = await withAdmin(async (c) =>
      (await c.query<{ auto_confirm: boolean }>('SELECT auto_confirm FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [o1.orgId, conn.connectionId])).rows[0],
    );
    expect(stillFalse?.auto_confirm).toBe(false);

    // Worker/system context cannot flip auto_confirm or insert a row with auto_confirm = true (separate txs after expected 42501), yet poll progress updates still work.
    await expect(
      inSystemTx(o1.orgId, (c) =>
        c.query('UPDATE ludy_finance.marketplace_connection SET auto_confirm = true WHERE org_id = $1 AND id = $2', [o1.orgId, conn.connectionId]),
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/MARKETPLACE_AUTO_CONFIRM_FORBIDDEN/) });

    await expect(
      inSystemTx(o1.orgId, async (c) => {
        const ch2 = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
           VALUES ($1, $2, 'marketplace_lazada', $3, 'Lazada test', 'active', $4)`,
          [o1.orgId, ch2, `ext-${ch2.slice(0, 8)}`, o1.owner],
        );
        return c.query(
          `INSERT INTO ludy_finance.marketplace_connection (org_id, id, legal_entity_id, channel_connection_id, provider, platform, auto_confirm)
           VALUES ($1, $2, $3, $4, 'marketplace_lazada', 'lazada', true)`,
          [o1.orgId, randomUUID(), o1.entityId, ch2],
        );
      }),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/MARKETPLACE_AUTO_CONFIRM_FORBIDDEN/) });

    await inSystemTx(o1.orgId, async (c) => {
      const pollUpdate = await c.query(
        `UPDATE ludy_finance.marketplace_connection SET poll_cursor = 'c1', last_poll_state = 'ok', last_polled_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
        [o1.orgId, conn.connectionId],
      );
      expect(pollUpdate.rowCount).toBe(1);
    });

    // User context cannot forge ingested_by_system = true on marketplace_connection_file.
    const userFileBytes = new TextEncoder().encode(`forged-link:${randomUUID()}`);
    const userFileSha = sha256Hex(userFileBytes);
    const userFile = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'manual.csv',
        contentType: 'text/csv',
        sizeBytes: userFileBytes.byteLength,
        sha256: userFileSha,
        storageKey: `org/${o1.orgId}/${userFileSha}`,
        generation: `content:${userFileSha}`,
        source: 'upload',
        legalEntityId: o1.entityId,
      },
      { actor: asUser(o1.owner), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      inUserTx(o1.owner, o1.orgId, (c) =>
        c.query(
          `INSERT INTO ludy_finance.marketplace_connection_file (org_id, marketplace_connection_id, file_id, ingested_by_system)
           VALUES ($1, $2, $3, true)`,
          [o1.orgId, conn.connectionId, userFile.fileId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/MARKETPLACE_LINK_SYSTEM_ONLY/) });

    // User context cannot forge recorded_by_system = true on ludy_kernel.extraction.
    await expect(
      inUserTx(o1.owner, o1.orgId, (c) =>
        c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, recorded_by_system)
           VALUES ($1, $2, 'unsupported', 'done', true)`,
          [o1.orgId, userFile.fileId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/EXTRACTION_SYSTEM_ONLY/) });

    // Neither user nor worker context can directly mutate ludy_kernel.tenant.marketplace_confirmed_profiles.
    await expect(
      inUserTx(o1.owner, o1.orgId, (c) =>
        c.query(
          `UPDATE ludy_kernel.tenant SET marketplace_confirmed_profiles = '{"shopee":["1"]}'::jsonb WHERE org_id = $1`,
          [o1.orgId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/MARKETPLACE_PROFILE_PROOF_IMMUTABLE/) });
    await expect(
      inSystemTx(o1.orgId, (c) =>
        c.query(
          `UPDATE ludy_kernel.tenant SET marketplace_confirmed_profiles = '{"shopee":["1"]}'::jsonb WHERE org_id = $1`,
          [o1.orgId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/MARKETPLACE_PROFILE_PROOF_IMMUTABLE/) });
  });

  it('blocks direct statement_state, non-order files, forged provenance/audits, mismatched profiles, re-reads, missing human confirm, inactive connections, and cross-org calls', async () => {
    const o1 = await seedOrg('o1-rt');
    const o2 = await seedOrg('o2-rt');
    const o1Tiktok = await seedConnection(o1, 'tiktok_shop');
    const o1Shopee = await seedConnection(o1, 'shopee');
    const o1Lazada = await seedConnection(o1, 'lazada');
    const o2Tiktok = await seedConnection(o2, 'tiktok_shop');

    // Only owners/admins may call set_auto_confirm; members, viewers, system, and cross-org callers fail.
    for (const badUser of [o1.member, o1.viewer]) {
      await expect(
        rt.execute('finance.marketplace_connection.set_auto_confirm', { id: o1Tiktok.connectionId, autoConfirm: true }, { actor: asUser(badUser), orgId: o1.orgId, idempotencyKey: randomUUID() }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      workerRt.execute('finance.marketplace_connection.set_auto_confirm', { id: o1Tiktok.connectionId, autoConfirm: true }, { actor: SYSTEM, orgId: o1.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('finance.marketplace_connection.set_auto_confirm', { id: o1Tiktok.connectionId, autoConfirm: true }, { actor: asUser(o2.owner), orgId: o2.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'MARKETPLACE_CONNECTION_NOT_FOUND' });

    // auto_confirm = false refuses system-actor confirm even when ingested by system.
    const offFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'shopee', connectionId: o1Shopee.connectionId });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: offFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Enable auto_confirm on o1 tiktok_shop WITHOUT prior human-confirmed tiktok_shop import -> refuses system actor, even after human reject.
    await rt.execute('finance.marketplace_connection.set_auto_confirm', { id: o1Tiktok.connectionId, autoConfirm: true }, { actor: asUser(o1.admin), orgId: o1.orgId, idempotencyKey: randomUUID() });
    const firstTiktok = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o1Tiktok.connectionId });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: firstTiktok }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await rt.execute('finance.marketplace.reject', { fileId: firstTiktok }, { actor: asUser(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() });

    const secondTiktok = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o1Tiktok.connectionId });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: secondTiktok }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Human confirms secondTiktok (profileVersion '1') -> unlocks tiktok_shop profileVersion '1' ONLY.
    await rt.execute('finance.marketplace.confirm', { fileId: secondTiktok }, { actor: asUser(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() });

    // Forged audit_event row in user context without real imported extraction + channel_order CANNOT unlock lazada auto-confirm!
    await rt.execute('finance.marketplace_connection.set_auto_confirm', { id: o1Lazada.connectionId, autoConfirm: true }, { actor: asUser(o1.owner), orgId: o1.orgId, idempotencyKey: randomUUID() });
    const fakeRefFileId = randomUUID();
    await inUserTx(
      o1.owner,
      o1.orgId,
      async (c) => {
        const sha = sha256Hex(new TextEncoder().encode('forged'));
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'finance.marketplace.confirm', $3, 'ok', NULL, NULL, $4, $5::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), sha, JSON.stringify({ fileId: fakeRefFileId, platform: 'lazada', profileVersion: '1' })],
        );
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'kernel.extraction.statement_state', $3, 'ok', 'kernel.file', $4, $5, $6::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), fakeRefFileId, sha, JSON.stringify({ state: 'imported' })],
        );
      },
      true,
    );
    const lazadaFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'lazada', profileVersion: '1', connectionId: o1Lazada.connectionId });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: lazadaFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // A different profileVersion ('2' or '1+columns') on the SAME already-confirmed platform (tiktok_shop) MUST fail closed,
    // even if a user SQL session inserts a forged imported extraction row for profileVersion '2' onto secondTiktok!
    await inUserTx(
      o1.owner,
      o1.orgId,
      (c) =>
        c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, legal_entity_id, method, status, result)
           VALUES ($1, $2, $3, 'unsupported', 'done', $4::jsonb)`,
          [
            o1.orgId,
            secondTiktok,
            o1.entityId,
            JSON.stringify({
              kind: 'marketplace_orders',
              summary: {
                state: 'imported',
                platform: 'tiktok_shop',
                profileVersion: '2',
                profileConfirmed: false,
                filename: 'forged.csv',
                orders: 1,
                lines: 1,
                from: '2026-11-10',
                to: '2026-11-10',
                stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
                unknownStatuses: [],
                ignoredRows: 0,
                newLines: 1,
                duplicateLines: 0,
              },
              lines: [],
            }),
          ],
        ),
      true,
    );
    const differentProfileFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '2', connectionId: o1Tiktok.connectionId, orderNo: 'INV-PROF2-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: differentProfileFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: differentProfileFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Forged audit_event + extraction rows (complete with stagedExtractionId + extractionId + newLines) without matching imported channel_order_line rows
    // CANNOT unlock auto-confirm (even on tiktok_shop which already has profile '1' orders)!
    const fakeProfile2File = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '3', connectionId: o1Tiktok.connectionId, orderNo: 'INV-FAKE3-01' });
    await inUserTx(
      o1.owner,
      o1.orgId,
      async (c) => {
        const { rows: stagedRows } = await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version DESC LIMIT 1`,
          [o1.orgId, fakeProfile2File],
        );
        const stagedId = stagedRows[0]!.id;
        const sha = sha256Hex(new TextEncoder().encode('forged-3'));
        const { rows: inserted } = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, legal_entity_id, method, status, result)
           VALUES ($1, $2, $3, 'unsupported', 'done', $4::jsonb) RETURNING id`,
          [
            o1.orgId,
            fakeProfile2File,
            o1.entityId,
            JSON.stringify({
              kind: 'marketplace_orders',
              summary: {
                state: 'imported',
                platform: 'tiktok_shop',
                profileVersion: '3',
                profileConfirmed: false,
                filename: 'forged3.csv',
                orders: 1,
                lines: 1,
                from: '2026-11-10',
                to: '2026-11-10',
                stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
                unknownStatuses: [],
                ignoredRows: 0,
                newLines: 1,
                duplicateLines: 0,
              },
              lines: [],
            }),
          ],
        );
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'kernel.extraction.statement_state', $3, 'ok', 'kernel.file', $4, $5, $6::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), fakeProfile2File, sha, JSON.stringify({ state: 'imported', extractionId: inserted[0]!.id, stagedExtractionId: stagedId, stagedVersion: 1, platform: 'tiktok_shop', profileVersion: '3' })],
        );
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'finance.marketplace.confirm', $3, 'ok', NULL, NULL, $4, $5::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), sha, JSON.stringify({ fileId: fakeProfile2File, legalEntityId: o1.entityId, stagedExtractionId: stagedId, stagedVersion: 1, platform: 'tiktok_shop', profileVersion: '3', newLines: 1, updatedLines: 0, duplicateLines: 0 })],
        );
      },
      true,
    );
    const probeProfile3 = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '3', connectionId: o1Tiktok.connectionId, orderNo: 'INV-PROF3-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: probeProfile3 }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: probeProfile3 }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // A forged user-inserted extraction (version 1, recorded_by_system = false) on a system-ingested file MUST fail closed!
    const forgedContent = new TextEncoder().encode(`forged-extract:${randomUUID()}`);
    const forgedSha = sha256Hex(forgedContent);
    const { fileId: forgedExtractFile } = await workerRt.execute<{ fileId: string }>(
      'finance.marketplace_connection.ingest_page',
      {
        marketplaceConnectionId: o1Tiktok.connectionId,
        filename: 'forged-extract.csv',
        contentType: 'text/csv',
        sizeBytes: forgedContent.byteLength,
        sha256: forgedSha,
        storageKey: `org/${o1.orgId}/${forgedSha}`,
        generation: `content:${forgedSha}`,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    await inUserTx(
      o1.owner,
      o1.orgId,
      (c) =>
        c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, legal_entity_id, method, status, result)
           VALUES ($1, $2, $3, 'unsupported', 'done', $4::jsonb)`,
          [
            o1.orgId,
            forgedExtractFile,
            o1.entityId,
            JSON.stringify({
              kind: 'marketplace_orders',
              summary: {
                state: 'staged',
                platform: 'tiktok_shop',
                profileVersion: '1',
                profileConfirmed: false,
                filename: 'forged-extract.csv',
                orders: 1,
                lines: 1,
                from: '2026-11-10',
                to: '2026-11-10',
                stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
                unknownStatuses: [],
                ignoredRows: 0,
              },
              lines: [
                { rowNo: 2, orderNo: 'INV-FORGED-01', lineKey: 'INV-FORGED-01-1', orderedAt: '2026-11-10', shippedAt: null, deliveredAt: null, stage: 'placed', statusLabel: null, sku: 'SKU-INV', itemName: 'Áo giả', quantity: '1', unitPrice: '100000', amount: '100000' },
              ],
            }),
          ],
        ),
      true,
    );
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: forgedExtractFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: forgedExtractFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Bank statements and marketplace_income reports STILL unconditionally reject system actor.
    const bankFile = await stageFile(o1, { kind: 'bank_statement' });
    const incomeFile = await stageFile(o1, { kind: 'marketplace_income', platform: 'tiktok_shop' });
    for (const nonOrderFile of [bankFile, incomeFile]) {
      await expect(workerRt.execute('kernel.extraction.statement_state', { fileId: nonOrderFile, state: 'imported' }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(workerRt.execute('kernel.extraction.statement_state', { fileId: nonOrderFile, state: 'rejected' }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // Unlinked manual upload AND user-linked file (ingested_by_system = false) reject system-actor confirm.
    const unlinkedFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1' });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: unlinkedFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const userLinkedFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o1Tiktok.connectionId, ingestedBySystem: false });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: userLinkedFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: userLinkedFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Direct kernel.extraction.statement_state call by system actor MUST fail FORBIDDEN EVEN ON AN ELIGIBLE file!
    const eligibleFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o1Tiktok.connectionId, orderNo: 'INV-DIRECT-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: eligibleFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: true });
    await expect(
      workerRt.execute('kernel.extraction.statement_state', { fileId: eligibleFile, state: 'imported' }, { actor: SYSTEM, orgId: o1.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      workerRt.execute('kernel.extraction.statement_state', { fileId: eligibleFile, state: 'rejected' }, { actor: SYSTEM, orgId: o1.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Nothing written to channel_order yet; now running finance.marketplace.confirm as system succeeds atomically.
    const ordersBefore = await withAdmin(async (c) =>
      Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.channel_order WHERE org_id = $1 AND order_no = 'INV-DIRECT-01'`, [o1.orgId])).rows[0]?.n),
    );
    expect(ordersBefore).toBe(0);
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: eligibleFile }, { actor: SYSTEM, orgId: o1.orgId })).resolves.toMatchObject({ newLines: 1 });

    // A human confirmation that only updates an existing order (newLines = 0, updatedLines = 1) still unlocks that profileVersion for auto-confirm.
    const advanceBytes = new TextEncoder().encode(`advance:${randomUUID()}`);
    const advanceSha = sha256Hex(advanceBytes);
    const { fileId: advanceFile } = await workerRt.execute<{ fileId: string }>(
      'finance.marketplace_connection.ingest_page',
      {
        marketplaceConnectionId: o1Tiktok.connectionId,
        filename: 'advance-v4.csv',
        contentType: 'text/csv',
        sizeBytes: advanceBytes.byteLength,
        sha256: advanceSha,
        storageKey: `org/${o1.orgId}/${advanceSha}`,
        generation: `content:${advanceSha}`,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    await workerRt.execute(
      'kernel.extraction.record',
      {
        fileId: advanceFile,
        method: 'unsupported',
        status: 'done',
        result: {
          kind: 'marketplace_orders',
          summary: {
            state: 'staged',
            platform: 'tiktok_shop',
            profileVersion: '4',
            profileConfirmed: false,
            filename: 'advance-v4.csv',
            orders: 1,
            lines: 1,
            from: '2026-11-10',
            to: '2026-11-10',
            stages: { placed: 0, shipped: 1, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
            unknownStatuses: [],
            ignoredRows: 0,
          },
          lines: [
            { rowNo: 2, orderNo: 'INV-DIRECT-01', lineKey: 'INV-DIRECT-01-1', orderedAt: '2026-11-10', shippedAt: '2026-11-11', deliveredAt: null, stage: 'shipped', statusLabel: null, sku: 'SKU-INV', itemName: 'Áo thử', quantity: '1', unitPrice: '100000', amount: '100000' },
          ],
        },
        checks: [],
        error: null,
        proposal: null,
        statement: true,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    await expect(rt.execute('finance.marketplace.confirm', { fileId: advanceFile }, { actor: asUser(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() })).resolves.toMatchObject({ newLines: 0, updatedLines: 1 });
    const v4AutoFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '4', connectionId: o1Tiktok.connectionId, orderNo: 'INV-V4-AUTO-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: v4AutoFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: true });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: v4AutoFile }, { actor: SYSTEM, orgId: o1.orgId })).resolves.toMatchObject({ newLines: 1 });

    // A human confirmation containing only a duplicate shipped line (without lostParcel) MUST still record profileVersion.
    const dupShippedBytes = new TextEncoder().encode(`dup-shipped:${randomUUID()}`);
    const dupShippedSha = sha256Hex(dupShippedBytes);
    const { fileId: dupShippedFile } = await workerRt.execute<{ fileId: string }>(
      'finance.marketplace_connection.ingest_page',
      {
        marketplaceConnectionId: o1Tiktok.connectionId,
        filename: 'dup-shipped-v9.csv',
        contentType: 'text/csv',
        sizeBytes: dupShippedBytes.byteLength,
        sha256: dupShippedSha,
        storageKey: `org/${o1.orgId}/${dupShippedSha}`,
        generation: `content:${dupShippedSha}`,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    await workerRt.execute(
      'kernel.extraction.record',
      {
        fileId: dupShippedFile,
        method: 'unsupported',
        status: 'done',
        result: {
          kind: 'marketplace_orders',
          summary: {
            state: 'staged',
            platform: 'tiktok_shop',
            profileVersion: '9',
            profileConfirmed: false,
            filename: 'dup-shipped-v9.csv',
            orders: 1,
            lines: 1,
            from: '2026-11-10',
            to: '2026-11-10',
            stages: { placed: 0, shipped: 1, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
            unknownStatuses: [],
            ignoredRows: 0,
          },
          lines: [
            { rowNo: 2, orderNo: 'INV-DIRECT-01', lineKey: 'INV-DIRECT-01-1', orderedAt: '2026-11-10', shippedAt: '2026-11-11', deliveredAt: null, stage: 'shipped', statusLabel: null, sku: 'SKU-INV', itemName: 'Áo thử', quantity: '1', unitPrice: '100000', amount: '100000' },
          ],
        },
        checks: [],
        error: null,
        proposal: null,
        statement: true,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    await expect(rt.execute('finance.marketplace.confirm', { fileId: dupShippedFile }, { actor: asUser(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() })).resolves.toMatchObject({ newLines: 0, updatedLines: 0, duplicateLines: 1 });
    const v9AutoFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '9', connectionId: o1Tiktok.connectionId, orderNo: 'INV-V9-AUTO-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: v9AutoFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: true });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: v9AutoFile }, { actor: SYSTEM, orgId: o1.orgId })).resolves.toMatchObject({ newLines: 1 });

    // Re-read extraction (version > 1) MUST NEVER auto-confirm, even with auto_confirm = true and human-confirmed profileVersion.
    const reReadFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o1Tiktok.connectionId, orderNo: 'INV-REREAD-01' });
    await rt.execute('kernel.file.reextract', { fileId: reReadFile }, { actor: asUser(o1.owner), orgId: o1.orgId, idempotencyKey: randomUUID() });
    await workerRt.execute(
      'kernel.extraction.record',
      {
        fileId: reReadFile,
        version: 2,
        method: 'unsupported',
        status: 'done',
        result: {
          kind: 'marketplace_orders',
          summary: {
            state: 'staged',
            platform: 'tiktok_shop',
            profileVersion: '1',
            profileConfirmed: false,
            filename: 'reread.csv',
            orders: 1,
            lines: 1,
            from: '2026-11-10',
            to: '2026-11-10',
            stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
            unknownStatuses: [],
            ignoredRows: 0,
          },
          lines: [
            { rowNo: 2, orderNo: 'INV-REREAD-01', lineKey: 'INV-REREAD-01-1', orderedAt: '2026-11-10', shippedAt: null, deliveredAt: null, stage: 'placed', statusLabel: null, sku: 'SKU-INV', itemName: 'Áo thử', quantity: '1', unitPrice: '100000', amount: '100000' },
          ],
        },
        checks: [],
        error: null,
        proposal: null,
        statement: true,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: reReadFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: reReadFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // A human confirming a re-read file (version 2) on a new profileVersion STILL records that profileVersion for later version-1 imports.
    const reReadV8File = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '7', connectionId: o1Tiktok.connectionId, orderNo: 'INV-REREAD-V8-01' });
    await rt.execute('kernel.file.reextract', { fileId: reReadV8File }, { actor: asUser(o1.owner), orgId: o1.orgId, idempotencyKey: randomUUID() });
    await workerRt.execute(
      'kernel.extraction.record',
      {
        fileId: reReadV8File,
        version: 2,
        method: 'unsupported',
        status: 'done',
        result: {
          kind: 'marketplace_orders',
          summary: {
            state: 'staged',
            platform: 'tiktok_shop',
            profileVersion: '8',
            profileConfirmed: false,
            filename: 'reread-v8.csv',
            orders: 1,
            lines: 1,
            from: '2026-11-10',
            to: '2026-11-10',
            stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
            unknownStatuses: [],
            ignoredRows: 0,
          },
          lines: [
            { rowNo: 2, orderNo: 'INV-REREAD-V8-01', lineKey: 'INV-REREAD-V8-01-1', orderedAt: '2026-11-10', shippedAt: null, deliveredAt: null, stage: 'placed', statusLabel: null, sku: 'SKU-INV', itemName: 'Áo thử', quantity: '1', unitPrice: '100000', amount: '100000' },
          ],
        },
        checks: [],
        error: null,
        proposal: null,
        statement: true,
      },
      { actor: SYSTEM, orgId: o1.orgId },
    );
    await expect(rt.execute('finance.marketplace.confirm', { fileId: reReadV8File }, { actor: asUser(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() })).resolves.toMatchObject({ newLines: 1 });
    const v8AutoFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '8', connectionId: o1Tiktok.connectionId, orderNo: 'INV-V8-AUTO-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: v8AutoFile }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: true });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: v8AutoFile }, { actor: SYSTEM, orgId: o1.orgId })).resolves.toMatchObject({ newLines: 1 });

    // Inactive connection rejects system confirm.
    const staleFile = await stageFile(o1, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o1Tiktok.connectionId });
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [o1.orgId, o1Tiktok.channelConnectionId]);
    });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: staleFile }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-org isolation: o2 has auto_confirm = true on tiktok_shop, no o2 human-confirmed import -> fails closed despite o1's human-confirmed import!
    await rt.execute('finance.marketplace_connection.set_auto_confirm', { id: o2Tiktok.connectionId, autoConfirm: true }, { actor: asUser(o2.owner), orgId: o2.orgId, idempotencyKey: randomUUID() });
    const o2File = await stageFile(o2, { kind: 'marketplace_orders', platform: 'tiktok_shop', profileVersion: '1', connectionId: o2Tiktok.connectionId });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: o2File }, { actor: SYSTEM, orgId: o2.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: staleFile }, { actor: SYSTEM, orgId: o2.orgId })).rejects.toMatchObject({ code: 'MARKETPLACE_NOT_STAGED' });

    // Entity-scoped member on entityB sees platformConfirmed: true consistently with the worker even though human confirm happened in entityA.
    const entityB = await withAdmin(async (c) =>
      String((await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`, [o1.orgId, o1.owner])).rows[0]?.id),
    );
    const branchConn = await withAdmin(async (c) => {
      const chId = randomUUID();
      const mcId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'marketplace_tiktok_shop', $3, 'TikTok B', 'active', $4)`,
        [o1.orgId, chId, `ext-${mcId.slice(0, 8)}`, o1.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.marketplace_connection (org_id, id, legal_entity_id, channel_connection_id, provider, platform, created_by)
         VALUES ($1, $2, $3, $4, 'marketplace_tiktok_shop', 'tiktok_shop', $5)`,
        [o1.orgId, mcId, entityB, chId, o1.owner],
      );
      return mcId;
    });
    const scopedUser = (await upsertIdentity(db, {
      issuer: 'mkt-auto-inv',
      subject: `scoped-${randomUUID().slice(0, 8)}`,
      email: `scoped-${randomUUID().slice(0, 8)}@mkt-auto-inv.test`,
      name: 'Scoped Member',
    })) as string;
    await withAdmin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o1.orgId, scopedUser]);
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, $3, 'external_accountant', $4, $5)`,
        [o1.orgId, randomUUID(), scopedUser, entityB, o1.owner],
      );
    });
    const scopedList = await rt.query<Array<{ id: string; platformConfirmed?: boolean }>>('finance.marketplace_connection.list', {}, { actor: asUser(scopedUser), orgId: o1.orgId });
    expect(scopedList.find((c) => c.id === branchConn)).toMatchObject({ platformConfirmed: true });
    expect(scopedList.find((c) => c.id === o1Tiktok.connectionId)).toBeUndefined();

    // Cross-entity forged update/dup audit MUST NOT satisfy default-entity order lookup for lazada!
    const crossEntityProbe = await stageFile(o1, { kind: 'marketplace_orders', platform: 'lazada', profileVersion: '1', connectionId: o1Lazada.connectionId, orderNo: 'INV-LAZ-CROSS-01' });
    await withAdmin(async (c) => {
      const foreignOrderId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no, ordered_at)
         VALUES ($1, $2, $3, 'lazada', 'INV-LAZ-CROSS-01', '2026-11-10')`,
        [o1.orgId, foreignOrderId, entityB],
      );
      await c.query(
        `INSERT INTO ludy_finance.channel_order_line (org_id, id, order_id, line_key, item_name, quantity, unit_price, amount, stage, source_sha256, source_row)
         VALUES ($1, $2, $3, 'INV-LAZ-CROSS-01-1', 'Áo thử', '1', '100000', '100000', 'placed', $4, 2)`,
        [o1.orgId, randomUUID(), foreignOrderId, sha256Hex(new TextEncoder().encode('cross-entity-order'))],
      );
    });
    await inUserTx(
      o1.owner,
      o1.orgId,
      async (c) => {
        const stagedRow = await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version DESC LIMIT 1`,
          [o1.orgId, crossEntityProbe],
        );
        const stagedId = stagedRow.rows[0]!.id;
        const inserted = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, legal_entity_id, method, status, result)
           VALUES ($1, $2, NULL, 'unsupported', 'done', $3::jsonb)
           RETURNING id`,
          [
            o1.orgId,
            crossEntityProbe,
            JSON.stringify({
              kind: 'marketplace_orders',
              summary: {
                state: 'imported',
                platform: 'lazada',
                profileVersion: '1',
                profileConfirmed: false,
                filename: 'laz-cross.csv',
                orders: 1,
                lines: 1,
                from: '2026-11-10',
                to: '2026-11-10',
                stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
                unknownStatuses: [],
                ignoredRows: 0,
                newLines: 0,
                duplicateLines: 1,
              },
              lines: [],
            }),
          ],
        );
        const sha = sha256Hex(new TextEncoder().encode('forged-cross'));
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'kernel.extraction.statement_state', $3, 'ok', 'kernel.file', $4, $5, $6::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), crossEntityProbe, sha, JSON.stringify({ state: 'imported', extractionId: inserted.rows[0]!.id, stagedExtractionId: stagedId, stagedVersion: 1, platform: 'lazada', profileVersion: '1' })],
        );
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'finance.marketplace.confirm', $3, 'ok', NULL, NULL, $4, $5::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), sha, JSON.stringify({ fileId: crossEntityProbe, legalEntityId: o1.entityId, stagedExtractionId: stagedId, stagedVersion: 1, platform: 'lazada', profileVersion: '1', newLines: 0, updatedLines: 0, duplicateLines: 1 })],
        );
      },
      true,
    );
    const lazadaProbeBlocked = await stageFile(o1, { kind: 'marketplace_orders', platform: 'lazada', profileVersion: '1', connectionId: o1Lazada.connectionId, orderNo: 'INV-LAZ-BLOCK-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: lazadaProbeBlocked }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });

    // Forged end-to-end user-staged extraction (recorded_by_system = false) + channel_order + audit rows MUST NOT unlock auto-confirm!
    await rt.execute('finance.marketplace_connection.set_auto_confirm', { id: o1Shopee.connectionId, autoConfirm: true }, { actor: asUser(o1.owner), orgId: o1.orgId, idempotencyKey: randomUUID() });
    await inUserTx(
      o1.owner,
      o1.orgId,
      async (c) => {
        const forgedUserFile = randomUUID();
        const sha = sha256Hex(new TextEncoder().encode('forged-user-staged'));
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by, generation)
           VALUES ($1, $2, $3, $4, 'forged-user.csv', 'text/csv', 12, 'upload', $5, $6)`,
          [o1.orgId, forgedUserFile, sha, `org/${o1.orgId}/${sha}`, o1.owner, `content:${sha}`],
        );
        const stagedInserted = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, legal_entity_id, method, status, result)
           VALUES ($1, $2, $3, 'unsupported', 'done', $4::jsonb)
           RETURNING id`,
          [
            o1.orgId,
            forgedUserFile,
            o1.entityId,
            JSON.stringify({
              kind: 'marketplace_orders',
              summary: {
                state: 'staged',
                platform: 'shopee',
                profileVersion: '7',
                profileConfirmed: false,
                filename: 'forged-user.csv',
                orders: 1,
                lines: 1,
                from: '2026-11-10',
                to: '2026-11-10',
                stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
                unknownStatuses: [],
                ignoredRows: 0,
              },
              lines: [
                { rowNo: 2, orderNo: 'INV-SHOP-FORGED-01', lineKey: 'INV-SHOP-FORGED-01-1', orderedAt: '2026-11-10', shippedAt: null, deliveredAt: null, stage: 'placed', statusLabel: null, sku: 'SKU-INV', itemName: 'Áo giả', quantity: '1', unitPrice: '100000', amount: '100000' },
              ],
            }),
          ],
        );
        const importedInserted = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, legal_entity_id, method, status, result)
           VALUES ($1, $2, $3, 'unsupported', 'done', $4::jsonb)
           RETURNING id`,
          [
            o1.orgId,
            forgedUserFile,
            o1.entityId,
            JSON.stringify({
              kind: 'marketplace_orders',
              summary: {
                state: 'imported',
                platform: 'shopee',
                profileVersion: '7',
                profileConfirmed: false,
                filename: 'forged-user.csv',
                orders: 1,
                lines: 1,
                from: '2026-11-10',
                to: '2026-11-10',
                stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 },
                unknownStatuses: [],
                ignoredRows: 0,
                newLines: 1,
                duplicateLines: 0,
              },
              lines: [],
            }),
          ],
        );
        const ordId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no, ordered_at)
           VALUES ($1, $2, $3, 'shopee', 'INV-SHOP-FORGED-01', '2026-11-10')`,
          [o1.orgId, ordId, o1.entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.channel_order_line (org_id, id, order_id, line_key, item_name, quantity, unit_price, amount, stage, source_sha256, source_row)
           VALUES ($1, $2, $3, 'INV-SHOP-FORGED-01-1', 'Áo giả', '1', '100000', '100000', 'placed', $4, 2)`,
          [o1.orgId, randomUUID(), ordId, sha],
        );
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'kernel.extraction.statement_state', $3, 'ok', 'kernel.file', $4, $5, $6::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), forgedUserFile, sha, JSON.stringify({ state: 'imported', extractionId: importedInserted.rows[0]!.id, stagedExtractionId: stagedInserted.rows[0]!.id, stagedVersion: 1, platform: 'shopee', profileVersion: '7' })],
        );
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
           VALUES ($1, 'user', $2, 'finance.marketplace.confirm', $3, 'ok', NULL, NULL, $4, $5::jsonb)`,
          [o1.orgId, o1.owner, randomUUID(), sha, JSON.stringify({ fileId: forgedUserFile, legalEntityId: o1.entityId, stagedExtractionId: stagedInserted.rows[0]!.id, stagedVersion: 1, platform: 'shopee', profileVersion: '7', newLines: 1, updatedLines: 0, duplicateLines: 0 })],
        );
      },
      true,
    );
    const shopeeV7Probe = await stageFile(o1, { kind: 'marketplace_orders', platform: 'shopee', profileVersion: '7', connectionId: o1Shopee.connectionId, orderNo: 'INV-SHOP-V7-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: shopeeV7Probe }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: false });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: shopeeV7Probe }, { actor: SYSTEM, orgId: o1.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Real human confirmation with uppercase fileId MUST still normalize and record (platform, profileVersion).
    await expect(
      rt.execute('finance.marketplace.confirm', { fileId: lazadaFile.toUpperCase() }, { actor: asUser(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() }),
    ).resolves.toMatchObject({ newLines: 1 });
    const lazadaUpperProbe = await stageFile(o1, { kind: 'marketplace_orders', platform: 'lazada', profileVersion: '1', connectionId: o1Lazada.connectionId, orderNo: 'INV-LAZ-UPPER-01' });
    expect(
      await workerRt.query<{ eligible: boolean }>('finance.marketplace_connection.auto_confirm_eligible', { fileId: lazadaUpperProbe }, { actor: SYSTEM, orgId: o1.orgId }),
    ).toEqual({ eligible: true });
    await expect(workerRt.execute('finance.marketplace.confirm', { fileId: lazadaUpperProbe }, { actor: SYSTEM, orgId: o1.orgId })).resolves.toMatchObject({ newLines: 1 });
  });
});
