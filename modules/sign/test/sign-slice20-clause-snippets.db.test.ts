// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 20 (#7731, Refs #3318):
//   - sign.clause_snippet.seed_defaults idempotency (6 deterministic Vietnamese SME starter clauses)
//   - sign.clause_snippet.upsert create/update, 409 case-insensitive duplicate title, {{ / }} tag neutralization
//   - sign.clause_snippet.list filters (search with %/_ escaping, category, templateKind)
//   - sign.clause_snippet.delete
//   - Cross-org isolation, viewer read-only (403 on writes, canManage=false), and ludy_kernel.org_purge cleanup
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PERSONAL_DATA_COLUMNS,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  SignClauseSnippetDeleteResult,
  SignClauseSnippetListResult,
  SignClauseSnippetRecord,
  SignClauseSnippetSeedDefaultsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  DEFAULT_VIETNAM_SME_CLAUSE_SNIPPETS,
  normalizeClauseSnippetBody,
  normalizeClauseSnippetTitle,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Slice 20 clause snippet helpers & privacy registry (#7731)', () => {
  it('neutralizes {{ and }} template tags in title and body', () => {
    expect(normalizeClauseSnippetTitle('  Điều khoản {{party_a}}  ')).toBe('Điều khoản { {party_a} }');
    expect(normalizeClauseSnippetBody('Thanh toán {{{amount}}} trong 5 ngày')).toBe(
      'Thanh toán { { {amount} } } trong 5 ngày',
    );
    expect(DEFAULT_VIETNAM_SME_CLAUSE_SNIPPETS).toHaveLength(6);
  });

  it('registers PERSONAL_DATA_COLUMNS for ludy_sign.clause_snippet', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.clause_snippet.title']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.clause_snippet.category']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.clause_snippet.body']).toMatchObject({ handling: 'keep_org' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.clause_snippet.template_kinds']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.clause_snippet.created_by']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.clause_snippet.updated_by']).toMatchObject({ handling: 'not_personal' });
  });
});

suite('eSign Slice 20 reusable SME clause snippets library on PostgreSQL 17 (#7731)', () => {
  const dbName = `ludy_test_sign_clauses_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's20-app-pw', ludy_worker: 's20-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's20-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 's20',
      subject: 'ownerA',
      email: 'ownera@example.com',
      name: 'Owner A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 's20',
      subject: 'memberA',
      email: 'membera@example.com',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 's20',
      subject: 'viewerA',
      email: 'viewera@example.com',
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 's20',
      subject: 'ownerB',
      email: 'ownerb@example.com',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Clauses A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Clauses B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('enforces seed_defaults idempotency, CRUD, 409 duplicate, {{ neutralization, filters, viewer 403, cross-org isolation, and org_purge', async () => {
    // 1. Viewer cannot write (upsert, seed_defaults, delete)
    await expect(
      runtime.execute('sign.clause_snippet.seed_defaults', {}, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      runtime.execute(
        'sign.clause_snippet.upsert',
        { title: 'Viewer forbidden', category: 'custom', body: 'Should fail' },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Seed 6 Vietnamese SME starter clauses idempotently
    const seeded1 = await runtime.execute<SignClauseSnippetSeedDefaultsResult>(
      'sign.clause_snippet.seed_defaults',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(seeded1.insertedCount).toBe(6);
    expect(seeded1.items).toHaveLength(6);
    expect(seeded1.canManage).toBe(true);

    const seeded2 = await runtime.execute<SignClauseSnippetSeedDefaultsResult>(
      'sign.clause_snippet.seed_defaults',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(seeded2.insertedCount).toBe(0);
    expect(seeded2.items).toHaveLength(6);

    // 3. Viewer can read seeded clauses with canManage=false
    const viewerList = await runtime.query<SignClauseSnippetListResult>(
      'sign.clause_snippet.list',
      {},
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(viewerList.items).toHaveLength(6);
    expect(viewerList.canManage).toBe(false);

    // 4. Upsert create with {{ / }} neutralization
    const created = await runtime.execute<SignClauseSnippetRecord>(
      'sign.clause_snippet.upsert',
      {
        title: '  Thanh toán 100%_đặc biệt {{amount}}  ',
        category: 'payment',
        body: 'Bên B thanh toán {{total}} trong 03 ngày làm việc.',
        templateKinds: ['service_agreement', 'service_agreement'],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(created.title).toBe('Thanh toán 100%_đặc biệt { {amount} }');
    expect(created.body).toBe('Bên B thanh toán { {total} } trong 03 ngày làm việc.');
    expect(created.templateKinds).toEqual(['service_agreement']);

    // 5. Duplicate case-insensitive title returns 409
    await expect(
      runtime.execute(
        'sign.clause_snippet.upsert',
        {
          title: 'thanh toán 100%_ĐẶC BIỆT { {amount} }',
          category: 'custom',
          body: 'Duplicate title check.',
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // 6. Upsert update existing snippet
    const updated = await runtime.execute<SignClauseSnippetRecord>(
      'sign.clause_snippet.upsert',
      {
        snippetId: created.id,
        title: 'Thanh toán 100%_đặc biệt cập nhật',
        category: 'warranty',
        body: 'Nội dung đã cập nhật cho điều khoản 100%_đặc biệt.',
        templateKinds: ['acceptance_minutes'],
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(updated.id).toBe(created.id);
    expect(updated.category).toBe('warranty');
    expect(updated.templateKinds).toEqual(['acceptance_minutes']);

    // 7. Filters: search (% and _ escaped), category, templateKind
    const searchHits = await runtime.query<SignClauseSnippetListResult>(
      'sign.clause_snippet.list',
      { search: '100%_đặc biệt' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(searchHits.items.map((item) => item.id)).toEqual([created.id]);

    const categoryHits = await runtime.query<SignClauseSnippetListResult>(
      'sign.clause_snippet.list',
      { category: 'penalty' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(categoryHits.items).toHaveLength(1);
    expect(categoryHits.items[0]?.category).toBe('penalty');

    const kindHits = await runtime.query<SignClauseSnippetListResult>(
      'sign.clause_snippet.list',
      { templateKind: 'mutual_nda' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(kindHits.items.length).toBeGreaterThanOrEqual(2);
    expect(kindHits.items.every((item) => item.templateKinds.includes('mutual_nda'))).toBe(true);

    // 8. Cross-org isolation: Org B sees 0 snippets from Org A and cannot delete Org A's snippet
    const orgBList = await runtime.query<SignClauseSnippetListResult>(
      'sign.clause_snippet.list',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBList.items).toHaveLength(0);

    const crossDelete = await runtime.execute<SignClauseSnippetDeleteResult>(
      'sign.clause_snippet.delete',
      { snippetId: created.id },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(crossDelete.deleted).toBe(false);

    // 9. Viewer cannot delete; owner can delete
    await expect(
      runtime.execute('sign.clause_snippet.delete', { snippetId: created.id }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    const ownDelete = await runtime.execute<SignClauseSnippetDeleteResult>(
      'sign.clause_snippet.delete',
      { snippetId: created.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownDelete).toEqual({ snippetId: created.id, deleted: true });

    // 10. ludy_kernel.org_purge deletes remaining 6 seeded clause_snippet rows cleanly
    await adminReplica(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA]);
    await adminPool!.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, now() - interval '45 days', 'user', $2::uuid, 'kernel.org.offboard', $3::uuid, 'ok', $5, '{}'::jsonb),
         ($1::uuid, now() - interval '40 days', 'system', NULL, 'kernel.org.export.record', $4::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
      [orgA, ownerA, randomUUID(), randomUUID(), '0'.repeat(64)],
    );
    const purgeClient = await adminPool!.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const p = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(p.rows[0]?.outcome).toBe('ok');
      expect(p.rows[0]?.counts.deleted['ludy_sign.clause_snippet']).toBe(6);
      await purgeClient.query('COMMIT');
    } catch (error) {
      await purgeClient.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      purgeClient.release();
    }

    const remaining = await adminPool!.query(
      `SELECT id FROM ludy_sign.clause_snippet WHERE org_id = $1::uuid`,
      [orgA],
    );
    expect(remaining.rows).toEqual([]);
  });
});
