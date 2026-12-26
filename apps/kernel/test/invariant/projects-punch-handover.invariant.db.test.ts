// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Projects Wave 42B Step 0 (#12626):
// Project Punch List / Snag List & Client Handover Sign-Off
// (`ludy_projects.project_punch_items`, `ludy_projects.project_punch_item_photos`,
// and `ludy_projects.project_handovers`).
//
// Two-step pre-registration:
//   - Before Wave 42B Slice 1 lands the schema migration creating the three tables,
//     every test case probes `to_regclass(...)` for all three tables, verifies the
//     Projects prerequisite schema objects exist, and passes WITHOUT calling `it.skip`
//     (`Invariant suite (from base)` fails on any skipped invariant test).
//   - If only a subset of the three tables exists, every test fails loudly.
//   - As soon as Slice 1 creates all three tables, all 5 invariant pillars enforce
//     strictly against PostgreSQL 17 and the command Runtime:
//       1. Tenancy PK (org_id, id), ENABLE + FORCE RLS, agent_write_guard, RESTRICTIVE
//          policies, composite FKs, G3 covering btree FK indexes, and pinned search_path.
//       2. Domain CHECK constraints (severity, punch status, photo kind, handover status),
//          composite code/number uniqueness, cross-org/cross-project FK rejection, and
//          prohibited float/money/naive-timestamp types.
//       3. Cross-tenant isolation, private-project visibility, and handover manager-only RLS.
//       4. `ludy_kernel.org_purge` full cleanup across all three tables (including signed
//          handovers) with zero orphans or FK violations.
//       5. Verification/sign-off integrity, signed handover immutability, template-project
//          guard, and agent isolation (`org_agent` and `member_vy` 0 rows + 42501 write refusal).
//
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  contentGeneration,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { aiRunFeature } from './fixtures/ai-run-feature.ts';
import { contextToken } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const WAVE42B_TABLES = [
  'ludy_projects.project_punch_items',
  'ludy_projects.project_punch_item_photos',
  'ludy_projects.project_handovers',
] as const;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('invariant (#12626): Wave 42B punch list, photos, and client handovers tenancy, RLS, immutability, and org_purge', () => {
  const dbName = `ludy_inv_w42b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

  let anyTablePresent = false;
  let allTablesPresent = false;

  type Person = { id: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projOwner: Person;
  let member: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let privateProjectId = '';
  let orgProjectId = '';
  let otherOrgProjectId = '';
  let templateProjectId = '';
  let vyAgentId = '';
  let vyRunId = '';
  let orgAgentId = '';
  let orgAgentRunId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function withRole<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.test`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w42b-inv.example.test',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  async function inviteAndJoin(
    targetOrgId: string,
    inviter: Person,
    who: Person,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: who.email, role },
      { actor: asMfa(inviter), orgId: targetOrgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(who) },
    );
  }

  const exec = <T>(targetOrgId: string, who: Person, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey: randomUUID() });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    appUrl = appU.toString();

    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';
    workerUrl = workerU.toString();

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    const presence = await admin(async (c) => {
      const { rows } = await c.query<{ count: string }>(
        `SELECT pg_catalog.count(*)::text AS count
           FROM pg_catalog.unnest($1::text[]) AS t(name)
          WHERE pg_catalog.to_regclass(t.name) IS NOT NULL`,
        [WAVE42B_TABLES],
      );
      return Number(rows[0]?.count ?? 0);
    });
    anyTablePresent = presence > 0;
    allTablesPresent = presence === WAVE42B_TABLES.length;

    if (!allTablesPresent) return;

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave42B Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave42B')).orgId;

    await inviteAndJoin(orgId, owner, adminUser, 'admin');
    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an rieng tu 42B',
        visibility: 'private',
        ownerUserId: projOwner.id,
      })
    ).projectId;
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: member.id });
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: viewer.id });

    orgProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an cong khai 42B',
        visibility: 'org',
        budgetCurrency: 'VND',
      })
    ).projectId;

    otherOrgProjectId = (
      await exec<{ projectId: string }>(otherOrgId, otherOrgOwner, 'projects.project.create', {
        name: 'Du an Org B 42B',
        visibility: 'org',
      })
    ).projectId;

    templateProjectId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
         VALUES ($1, $2, 'Template 42B', $3, 'org', 'active', true)`,
        [orgId, templateProjectId, owner.id],
      );
    });

    vyAgentId = randomUUID();
    vyRunId = randomUUID();
    orgAgentId = randomUUID();
    orgAgentRunId = randomUUID();

    let feat: { cols: string; vals: string } = { cols: '', vals: '' };
    await admin(async (c) => {
      feat = await aiRunFeature(c, 'notes.summary');
    });

    await withRole(appUrl, async (uc) => {
      await uc.query('BEGIN');
      try {
        await uc.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(owner.id, orgId),
        ]);
        await uc.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Owner 42B', 'member_vy', $3, $3)`,
          [orgId, vyAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at${feat.cols})
           VALUES ($1, $2, $3, 'notes', 'running', now(), now() + interval '1 hour'${feat.vals})`,
          [orgId, vyRunId, vyAgentId],
        );
        const defaultLe = await uc.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default LIMIT 1`,
          [orgId],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, created_by)
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave42B', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave42B Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
          [orgId, orgAgentId, defaultLe.rows[0]!.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
           VALUES ($1, $2, $3, 'finance', 'running', now(), now() + interval '1 hour')`,
          [orgId, orgAgentRunId, orgAgentId],
        );
        await uc.query('COMMIT');
      } catch (err) {
        await uc.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('Pillar 1: pins tenancy PK, ENABLE + FORCE RLS, RESTRICTIVE policies, composite FKs, G3 indexes, and search_path', async () => {
    if (!anyTablePresent) {
      const prereqs = await admin(async (c) => {
        const { rows } = await c.query<{ ok: boolean }>(`
          SELECT (
            pg_catalog.to_regclass('ludy_projects.project') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_subcontract') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_task') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_kernel.tenant_member') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.project_owner_write_allowed(uuid,uuid)') IS NOT NULL
          ) AS ok
        `);
        return Boolean(rows[0]?.ok);
      });
      expect(prereqs, 'Wave 42B prerequisite Projects tables and helpers exist ahead of Slice 1').toBe(true);
      return;
    }
    expect(allTablesPresent, 'all three Wave 42B tables must land together').toBe(true);

    await admin(async (c) => {
      for (const fqTable of WAVE42B_TABLES) {
        const tableName = fqTable.split('.')[1]!;
        const { rows: meta } = await c.query<{ rls: boolean; force_rls: boolean; has_guard: boolean }>(
          `SELECT c.relrowsecurity AS rls,
                  c.relforcerowsecurity AS force_rls,
                  EXISTS (
                    SELECT 1 FROM pg_catalog.pg_trigger tg
                     WHERE tg.tgrelid = c.oid
                       AND tg.tgname = 'agent_write_guard'
                       AND NOT tg.tgisinternal
                       AND tg.tgenabled = 'O'
                       AND tg.tgqual IS NULL
                       AND pg_catalog.cardinality(tg.tgattr::pg_catalog.int2[]) = 0
                       AND tg.tgfoid = 'ludy_kernel.agent_write_guard()'::pg_catalog.regprocedure
                  ) AS has_guard
             FROM pg_catalog.pg_class c
            WHERE c.oid = $1::pg_catalog.regclass`,
          [fqTable],
        );
        expect(meta, `${fqTable} RLS + FORCE RLS + agent_write_guard`).toEqual([
          { rls: true, force_rls: true, has_guard: true },
        ]);

        const { rows: pk } = await c.query<{ cols: string[] }>(
          `SELECT ARRAY(
                    SELECT a.attname::text
                      FROM pg_catalog.unnest(p.conkey) WITH ORDINALITY k(attnum, ord)
                      JOIN pg_catalog.pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = k.attnum
                     ORDER BY k.ord
                  ) AS cols
             FROM pg_catalog.pg_constraint p
            WHERE p.conrelid = $1::pg_catalog.regclass
              AND p.contype = 'p'`,
          [fqTable],
        );
        expect(pk, `${fqTable} composite primary key`).toEqual([{ cols: ['org_id', 'id'] }]);

        const { rows: pols } = await c.query<{
          policyname: string;
          permissive: string;
          cmd: string;
          qual: string | null;
          with_check: string | null;
        }>(
          `SELECT policyname, permissive, cmd, qual, with_check
             FROM pg_catalog.pg_policies
            WHERE schemaname = 'ludy_projects' AND tablename = $1`,
          [tableName],
        );
        expect(
          pols.some((p) => p.policyname === 'tenant_isolation' && p.permissive === 'PERMISSIVE' && p.cmd === 'ALL'),
          `${fqTable} tenant_isolation`,
        ).toBe(true);
        expect(
          pols.some((p) => p.policyname === 'project_visibility' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL'),
          `${fqTable} project_visibility`,
        ).toBe(true);
        expect(
          pols.some((p) => p.policyname === 'briefing_sealed_closed' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL'),
          `${fqTable} briefing_sealed_closed`,
        ).toBe(true);
        expect(
          pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'SELECT' && (p.qual ?? '').includes('ctx_actor_type')),
          `${fqTable} user/system-only SELECT`,
        ).toBe(true);

        if (fqTable === 'ludy_projects.project_handovers') {
          expect(
            pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'INSERT' && (p.with_check ?? '').includes('project_owner_write_allowed')),
            `${fqTable} project_owner_write_allowed INSERT`,
          ).toBe(true);
          expect(
            pols.some(
              (p) =>
                p.permissive === 'RESTRICTIVE' &&
                p.cmd === 'UPDATE' &&
                (p.qual ?? '').includes('project_owner_write_allowed') &&
                (p.with_check ?? '').includes('project_owner_write_allowed'),
            ),
            `${fqTable} project_owner_write_allowed UPDATE`,
          ).toBe(true);
          expect(
            pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'DELETE' && (p.qual ?? '').includes('project_owner_write_allowed')),
            `${fqTable} project_owner_write_allowed DELETE`,
          ).toBe(true);
        }

        // Every trigger function attached to this table must pin search_path = pg_catalog, pg_temp and revoke PUBLIC execute
        const { rows: unpinnedTriggers } = await c.query<{ tgname: string; proname: string; proconfig: string[] | null }>(
          `SELECT tg.tgname, p.proname, p.proconfig
             FROM pg_catalog.pg_trigger tg
             JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
            WHERE tg.tgrelid = $1::pg_catalog.regclass
              AND NOT tg.tgisinternal
              AND (
                p.proconfig IS NULL
                OR NOT ('search_path=pg_catalog, pg_temp' = ANY(p.proconfig))
                OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
              )`,
          [fqTable],
        );
        expect(unpinnedTriggers, `${fqTable} trigger functions must set search_path = pg_catalog, pg_temp and revoke PUBLIC execute`).toEqual([]);

        // Every composite tenant FK must have a G3 covering btree index
        const { rows: uncoveredFks } = await c.query<{ conname: string }>(
          `SELECT co.conname
             FROM pg_catalog.pg_constraint co
            WHERE co.conrelid = $1::pg_catalog.regclass
              AND co.contype = 'f'
              AND co.confrelid <> 'ludy_kernel.tenant'::pg_catalog.regclass
              AND NOT EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_index i
                  JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
                  JOIN pg_catalog.pg_am am ON am.oid = ic.relam
                 WHERE i.indrelid = co.conrelid
                   AND i.indisvalid
                   AND i.indisready
                   AND am.amname = 'btree'
                   AND i.indnkeyatts >= pg_catalog.cardinality(co.conkey)
                   AND (
                     i.indpred IS NULL
                     OR EXISTS (
                       SELECT 1
                         FROM pg_catalog.unnest(co.conkey) AS fk_attnum
                         JOIN pg_catalog.pg_attribute fk_a
                           ON fk_a.attrelid = co.conrelid AND fk_a.attnum = fk_attnum
                        WHERE NOT fk_a.attnotnull
                          AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) IN (
                            pg_catalog.quote_ident(fk_a.attname) || ' IS NOT NULL',
                            '(' || pg_catalog.quote_ident(fk_a.attname) || ' IS NOT NULL)'
                          )
                     )
                   )
                   AND (SELECT pg_catalog.array_agg(k ORDER BY k) FROM pg_catalog.unnest(co.conkey) AS k)
                     = (
                         SELECT pg_catalog.array_agg(u.k ORDER BY u.k)
                           FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(k, ord)
                          WHERE u.ord <= pg_catalog.cardinality(co.conkey)
                       )
              )`,
          [fqTable],
        );
        expect(uncoveredFks, `${fqTable} composite FKs must have covering btree indexes`).toEqual([]);
      }

      // Composite FK target pins per table
      const { rows: punchFkTargets } = await c.query<{ target: string }>(`
        SELECT DISTINCT co.confrelid::pg_catalog.regclass::text AS target
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_punch_items'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_subcontract'::pg_catalog.regclass,
             'ludy_projects.project_task'::pg_catalog.regclass,
             'ludy_kernel.tenant_member'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(punchFkTargets.map((r) => r.target)).toEqual([
        'ludy_kernel.tenant_member',
        'ludy_projects.project',
        'ludy_projects.project_subcontract',
        'ludy_projects.project_task',
      ]);

      const { rows: photoFkTargets } = await c.query<{ target: string }>(`
        SELECT DISTINCT co.confrelid::pg_catalog.regclass::text AS target
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_punch_item_photos'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_punch_items'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(photoFkTargets.map((r) => r.target)).toEqual([
        'ludy_projects.project',
        'ludy_projects.project_punch_items',
      ]);

      // Handovers must reference project via composite (org_id, project_id) FK and must NOT carry any cross-module FK to ludy_sign.* (G3 rule)
      const { rows: handoverProjectFk } = await c.query<{ cols: string[] }>(`
        SELECT ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_handovers'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid = 'ludy_projects.project'::pg_catalog.regclass
      `);
      expect(handoverProjectFk, 'project_handovers must carry composite (org_id, project_id) FK to project').toEqual([
        { cols: ['org_id', 'project_id'] },
      ]);

      const { rows: handoverCrossModFks } = await c.query<{ conname: string }>(`
        SELECT co.conname
          FROM pg_catalog.pg_constraint co
          JOIN pg_catalog.pg_class target ON target.oid = co.confrelid
          JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
         WHERE co.conrelid = 'ludy_projects.project_handovers'::pg_catalog.regclass
           AND co.contype = 'f'
           AND ns.nspname NOT IN ('ludy_projects', 'ludy_kernel')
      `);
      expect(handoverCrossModFks, 'project_handovers must not have cross-module FKs (G3)').toEqual([]);
    });
  });

  it('Pillar 2: enforces domain CHECK constraints, uniqueness, and cross-org / cross-project FK isolation', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 42B tables must land together').toBe(true);

    await admin(async (c) => {
      // No float/money/naive-timestamp columns on any of the three tables
      const { rows: badTypes } = await c.query<{ rel: string; attname: string; typ: string }>(
        `SELECT a.attrelid::pg_catalog.regclass::text AS rel,
                a.attname,
                pg_catalog.format_type(a.atttypid, NULL) AS typ
           FROM pg_catalog.pg_attribute a
          WHERE a.attrelid = ANY($1::pg_catalog.regclass[])
            AND a.attnum > 0
            AND NOT a.attisdropped
            AND a.atttypid IN (
              'pg_catalog.float4'::pg_catalog.regtype,
              'pg_catalog.float8'::pg_catalog.regtype,
              'pg_catalog.money'::pg_catalog.regtype,
              'pg_catalog.timestamp'::pg_catalog.regtype
            )`,
        [WAVE42B_TABLES],
      );
      expect(badTypes, 'Wave 42B tables must not use float, money, or naive timestamp columns').toEqual([]);

      // Invalid severity on project_punch_items rejected (23514)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, 'PL-BAD-SEV', 'Bad severity', '', 'Floor 1', 'urgent', 'open', '', false, $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Invalid status on project_punch_items rejected (23514)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, 'PL-BAD-ST', 'Bad status', '', 'Floor 1', 'major', 'closed', '', false, $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Seed valid punch item, verify duplicate (org_id, project_id, code) fails with 23505
      const punchId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_punch_items
           (org_id, id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
         VALUES ($1, $2, $3, 'PL-001', 'Wall crack near lobby', 'Hairline crack', 'Lobby L1', 'critical', 'open', '', false, $4)`,
        [orgId, punchId, orgProjectId, owner.id],
      );

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, 'PL-001', 'Duplicate code', '', 'Lobby L1', 'minor', 'open', '', false, $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Cross-org project_id rejected by composite FK (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, 'PL-XORG', 'Cross org project', '', 'Floor 1', 'minor', 'open', '', false, $3)`,
          [orgId, otherOrgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org / cross-project subcontract_id rejected by composite FK (23503)
      const otherSubcontractId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_subcontract
           (org_id, id, project_id, code, vendor_name, vendor_contact, title, scope_summary, contract_amount, currency, retention_percent, status, created_by)
         VALUES ($1, $2, $3, 'SUB-X42B', 'Sub B', '', 'Subcontract B', '', '10000000.00', 'VND', '5.00', 'active', $4)`,
        [otherOrgId, otherSubcontractId, otherOrgProjectId, otherOrgOwner.id],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, subcontract_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, $3, 'PL-XSUB', 'Cross org subcontract', '', 'Floor 1', 'minor', 'open', '', false, $4)`,
          [orgId, orgProjectId, otherSubcontractId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Invalid photo kind rejected (23514)
      const badPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_item_photos
             (org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by)
           VALUES ($1, $2, $3, $4, 'progress', $5, 'Invalid kind', $6)`,
          [orgId, badPhotoId, orgProjectId, punchId, `projects/${orgId}/${badPhotoId}`, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Cross-project punch_item_id on photo rejected by composite FK (23503)
      const crossPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_item_photos
             (org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by)
           VALUES ($1, $2, $3, $4, 'before', $5, 'Wrong project', $6)`,
          [orgId, crossPhotoId, privateProjectId, punchId, `projects/${orgId}/${crossPhotoId}`, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Invalid handover status rejected (23514)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_handovers
             (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
           VALUES ($1, $2, 'HO-BAD', 'Bad status handover', DATE '2026-12-25', 'approved', 'Scope', 'Client A', '', false, $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Valid handover + duplicate (org_id, project_id, handover_number) rejected (23505)
      await c.query(
        `INSERT INTO ludy_projects.project_handovers
           (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
         VALUES ($1, $2, 'HO-001', 'Phase 1 Handover', DATE '2026-12-25', 'draft', 'Lobby + MEP', 'Client A', 'a@example.test', false, $3)`,
        [orgId, orgProjectId, owner.id],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_handovers
             (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
           VALUES ($1, $2, 'HO-001', 'Duplicate Handover Number', DATE '2026-12-25', 'draft', 'Dup', 'Client A', '', false, $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Cross-org project_id on handover rejected (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_handovers
             (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
           VALUES ($1, $2, 'HO-XORG', 'Cross org handover', DATE '2026-12-25', 'draft', '', 'Client B', '', false, $3)`,
          [orgId, otherOrgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
    });
  });

  it('Pillar 3: isolates cross-tenant, private-project outsider, and non-manager handover writes via RLS', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 42B tables must land together').toBe(true);

    const seededPunchId = randomUUID();
    const seededPhotoId = randomUUID();
    const seededHandoverId = randomUUID();

    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(projOwner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      await c.query(
        `INSERT INTO ludy_projects.project_punch_items
           (org_id, id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
         VALUES ($1, $2, $3, 'PL-PRIV-1', 'Private snag', 'Private desc', 'Room 201', 'major', 'open', '', false, $4)`,
        [orgId, seededPunchId, privateProjectId, projOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_punch_item_photos
           (org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by)
         VALUES ($1, $2, $3, $4, 'before', $5, 'Private photo', $6)`,
        [orgId, seededPhotoId, privateProjectId, seededPunchId, `projects/${orgId}/${seededPhotoId}`, projOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_handovers
           (org_id, id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
         VALUES ($1, $2, $3, 'HO-PRIV-1', 'Private Handover', DATE '2026-12-25', 'draft', 'Private scope', 'Private Client', '', false, $4)`,
        [orgId, seededHandoverId, privateProjectId, projOwner.id],
      );
      await c.query('COMMIT');
    });

    // Cross-tenant Org B owner cannot read or mutate Org A rows across all three tables
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        otherOrgId,
        contextToken(otherOrgOwner.id, otherOrgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const fqTable of WAVE42B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
        expect(Number(seen.rows[0]?.n ?? -1), `Org B reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_xorg_punch');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, 'PL-HACK', 'Hack', '', '', 'minor', 'open', '', false, $3)`,
          [orgId, privateProjectId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_punch');

      await c.query('SAVEPOINT sp_xorg_photo');
      const hackPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_item_photos
             (org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by)
           VALUES ($1, $2, $3, $4, 'before', $5, 'Hack', $6)`,
          [orgId, hackPhotoId, privateProjectId, seededPunchId, `projects/${orgId}/${hackPhotoId}`, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_photo');

      await c.query('SAVEPOINT sp_xorg_ho');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_handovers
             (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
           VALUES ($1, $2, 'HO-HACK', 'Hack', DATE '2026-12-25', 'draft', '', 'Hack', '', false, $3)`,
          [orgId, privateProjectId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_ho');

      expect((await c.query(`UPDATE ludy_projects.project_punch_items SET title = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededPunchId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE ludy_projects.project_punch_item_photos SET caption = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededPhotoId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE ludy_projects.project_handovers SET title = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededHandoverId])).rowCount).toBe(0);

      expect((await c.query(`DELETE FROM ludy_projects.project_punch_item_photos WHERE org_id = $1 AND id = $2`, [orgId, seededPhotoId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_punch_items WHERE org_id = $1 AND id = $2`, [orgId, seededPunchId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2`, [orgId, seededHandoverId])).rowCount).toBe(0);

      await c.query('ROLLBACK');
    });

    // Org A private-project non-member outsider sees 0 rows across all three tables
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(outsider.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const [fqTable, id] of [
        ['ludy_projects.project_punch_items', seededPunchId],
        ['ludy_projects.project_punch_item_photos', seededPhotoId],
        ['ludy_projects.project_handovers', seededHandoverId],
      ] as const) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1 AND id = $2`, [orgId, id]);
        expect(Number(seen.rows[0]?.n ?? -1), `private outsider reads 0 from ${fqTable}`).toBe(0);
      }
      await c.query('ROLLBACK');
    });

    // Non-manager members (plain member and viewer) can SELECT private-project handovers they belong to,
    // while direct INSERT/UPDATE/DELETE on project_handovers are refused by RLS (project_owner_write_allowed).
    for (const nonManager of [member, viewer] as const) {
      await withRole(appUrl, async (c) => {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(nonManager.id, orgId),
        ]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        const seen = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2`,
          [orgId, seededHandoverId],
        );
        expect(Number(seen.rows[0]?.n ?? -1)).toBe(1);

        await c.query('SAVEPOINT sp_nm_ho_ins');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_handovers
               (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
             VALUES ($1, $2, 'HO-BYPASS', 'Bypass', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)`,
            [orgId, privateProjectId, nonManager.id],
          ),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
        await c.query('ROLLBACK TO SAVEPOINT sp_nm_ho_ins');

        expect((await c.query(`UPDATE ludy_projects.project_handovers SET title = 'bypass' WHERE org_id = $1 AND id = $2`, [orgId, seededHandoverId])).rowCount).toBe(0);
        expect((await c.query(`DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2`, [orgId, seededHandoverId])).rowCount).toBe(0);
        await c.query('ROLLBACK');
      });
    }

    // Org admin can update draft handovers on the project
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(adminUser.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      const upd = await c.query(
        `UPDATE ludy_projects.project_handovers SET scope_summary = 'admin-ok' WHERE org_id = $1 AND id = $2`,
        [orgId, seededHandoverId],
      );
      expect(upd.rowCount).toBe(1);
      await c.query('ROLLBACK');
    });
  });

  it('Pillar 4: deletes all three Wave 42B tables cleanly via ludy_kernel.org_purge (including signed handovers) with zero orphans', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 42B tables must land together').toBe(true);

    const purgeOwner = await createPerson('purge-owner-42b');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 42B')).orgId;
    const purgeProj = await exec<{ projectId: string }>(purgeOrgId, purgeOwner, 'projects.project.create', {
      name: 'Du an Purge 42B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    const subId = randomUUID();
    const punchId = randomUUID();
    const photoId = randomUUID();
    const handoverId = randomUUID();
    const dayMs = 24 * 60 * 60 * 1000;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_subcontract
           (org_id, id, project_id, code, vendor_name, vendor_contact, title, scope_summary, contract_amount, currency, retention_percent, status, created_by)
         VALUES ($1, $2, $3, 'SUB-P42B', 'NCC Purge', '', 'Subcontract Purge', '', '20000000.00', 'VND', '5.00', 'active', $4)`,
        [purgeOrgId, subId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_punch_items
           (org_id, id, project_id, subcontract_id, code, title, description, location, severity, status, verified_by, verified_at, resolution_note, tainted, created_by)
         VALUES ($1, $2, $3, $4, 'PL-P42B', 'Purge punch item', 'Desc', 'Zone A', 'major', 'verified', $5, now(), 'Fixed', false, $5)`,
        [purgeOrgId, punchId, purgeProj.projectId, subId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_punch_item_photos
           (org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by)
         VALUES ($1, $2, $3, $4, 'verification', $5, 'Purge verification photo', $6)`,
        [purgeOrgId, photoId, purgeProj.projectId, punchId, `projects/${purgeOrgId}/${photoId}`, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_handovers
           (org_id, id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, signed_by_client_name, signed_at, portal_visible, created_by)
         VALUES ($1, $2, $3, 'HO-P42B', 'Purge Signed Handover', DATE '2026-12-25', 'signed', 'Complete scope', 'Client Purge', 'c@example.test', 'Nguyen Van Khach', now(), true, $4)`,
        [purgeOrgId, handoverId, purgeProj.projectId, purgeOwner.id],
      );

      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgId]);
      await c.query('COMMIT');

      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, {
      ref: purgeOrgId,
      reason: 'Wave 42B Step 0 invariant purge check',
    });
    expect(purgeOutcome.kind).toBe('purged');

    await admin(async (c) => {
      for (const fqTable of WAVE42B_TABLES) {
        const { rows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [purgeOrgId]);
        expect(Number(rows[0]?.n ?? -1), `${fqTable} has 0 remaining rows after org_purge`).toBe(0);
      }
    });
  });

  it('Pillar 5: enforces verification/sign-off integrity, signed handover immutability, template guard, and agent isolation', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 42B tables must land together').toBe(true);

    // 1. Agent contexts (org_agent and member_vy) read 0 rows and are denied writes with 42501 across all 3 tables
    const seedPunchForPhoto = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_punch_items
           (org_id, id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
         VALUES ($1, $2, $3, 'PL-AGENT-SEED', 'Agent probe seed', '', 'Zone B', 'minor', 'open', '', false, $4)`,
        [orgId, seedPunchForPhoto, orgProjectId, owner.id],
      );
    });

    await withRole(workerUrl, async (c) => {
      for (const [label, fnName, agentId, runId] of [
        ['org_agent', 'enter_agent_context', orgAgentId, orgAgentRunId],
        ['member_vy', 'enter_member_vy_context', vyAgentId, vyRunId],
      ] as const) {
        await c.query('BEGIN');
        await c.query(`SELECT ludy_kernel.${fnName}($1::uuid, $2::uuid, $3::uuid)`, [orgId, agentId, runId]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        for (const fqTable of WAVE42B_TABLES) {
          const countRes = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
          expect(Number(countRes.rows[0]?.n ?? -1), `${label} reads 0 rows from ${fqTable}`).toBe(0);
        }

        await c.query('SAVEPOINT sp_agent_punch');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_punch_items
               (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
             VALUES ($1, $2, 'PL-AI-1', 'Agent punch', '', '', 'minor', 'open', '', false, $3)`,
            [orgId, orgProjectId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_punch');

        await c.query('SAVEPOINT sp_agent_photo');
        const aiPhotoId = randomUUID();
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_punch_item_photos
               (org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by)
             VALUES ($1, $2, $3, $4, 'before', $5, 'Agent photo', $6)`,
            [orgId, aiPhotoId, orgProjectId, seedPunchForPhoto, `projects/${orgId}/${aiPhotoId}`, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_photo');

        await c.query('SAVEPOINT sp_agent_ho');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_handovers
               (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, signed_by_client_name, signed_at, portal_visible, created_by)
             VALUES ($1, $2, 'HO-AI-1', 'Agent handover', DATE '2026-12-25', 'signed', '', 'Client', '', 'AI', now(), false, $3)`,
            [orgId, orgProjectId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_ho');

        await c.query('ROLLBACK');
      }
    });

    // 2. Verification integrity on project_punch_items and sign-off integrity on project_handovers
    await admin(async (c) => {
      for (const closedStatus of ['verified', 'waived'] as const) {
        for (const [vBy, vAt] of [
          [null, null],
          [null, new Date().toISOString()],
          [owner.id, null],
        ] as const) {
          await expect(
            c.query(
              `INSERT INTO ludy_projects.project_punch_items
                 (org_id, project_id, code, title, description, location, severity, status, verified_by, verified_at, resolution_note, tainted, created_by)
               VALUES ($1, $2, $3, 'Missing verifier', '', '', 'minor', $4, $5, $6, '', false, $7)`,
              [orgId, orgProjectId, `PL-MV-${randomUUID().slice(0, 6).toUpperCase()}`, closedStatus, vBy, vAt, owner.id],
            ),
          ).rejects.toMatchObject({ code: '23514' });
        }
      }

      for (const openStatus of ['open', 'in_progress', 'ready_for_verify'] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_punch_items
               (org_id, project_id, code, title, description, location, severity, status, verified_by, verified_at, resolution_note, tainted, created_by)
             VALUES ($1, $2, $3, 'Premature verifier', '', '', 'minor', $4, $5, now(), '', false, $5)`,
            [orgId, orgProjectId, `PL-PV-${randomUUID().slice(0, 6).toUpperCase()}`, openStatus, owner.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Signed handover requires BOTH non-blank signed_by_client_name AND non-null signed_at
      for (const [signer, signedAt] of [
        [null, null],
        [null, new Date().toISOString()],
        ['   ', new Date().toISOString()],
        ['Client Signer', null],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_handovers
               (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, signed_by_client_name, signed_at, portal_visible, created_by)
             VALUES ($1, $2, $3, 'Bad signed handover', DATE '2026-12-25', 'signed', '', 'Client', '', $4, $5, false, $6)`,
            [orgId, orgProjectId, `HO-BS-${randomUUID().slice(0, 6).toUpperCase()}`, signer, signedAt, owner.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Draft / ready handover forbids non-null signed_at
      for (const preSignStatus of ['draft', 'ready'] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_handovers
               (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, signed_at, portal_visible, created_by)
             VALUES ($1, $2, $3, 'Premature signed_at', DATE '2026-12-25', $4, '', 'Client', '', now(), false, $5)`,
            [orgId, orgProjectId, `HO-PS-${randomUUID().slice(0, 6).toUpperCase()}`, preSignStatus, owner.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Template project forbidden on punch items and handovers (PROJECT_TEMPLATE_FORBIDDEN, 23514)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_punch_items
             (org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by)
           VALUES ($1, $2, 'PL-TPL-1', 'On template', '', '', 'minor', 'open', '', false, $3)`,
          [orgId, templateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_handovers
             (org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by)
           VALUES ($1, $2, 'HO-TPL-1', 'On template', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)`,
          [orgId, templateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    // 3. Signed handover immutability at DB boundary for tenant user context
    const signedHandoverId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_handovers
           (org_id, id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, signed_by_client_name, signed_at, portal_visible, created_by)
         VALUES ($1, $2, $3, 'HO-SIGNED-1', 'Final Handover', DATE '2026-12-25', 'signed', 'Final signed scope', 'Client Signed', 'signed@example.test', 'Tran Thi Khach', now(), true, $4)`,
        [orgId, signedHandoverId, orgProjectId, owner.id],
      );
    });

    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(owner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      const immutCodes = new Set(['42501', '23514']);

      for (const [label, sql, params] of [
        [
          'tampering title on signed handover',
          `UPDATE ludy_projects.project_handovers SET title = 'Tampered' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'tampering scope_summary on signed handover',
          `UPDATE ludy_projects.project_handovers SET scope_summary = 'Tampered' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'tampering signed_by_client_name on signed handover',
          `UPDATE ludy_projects.project_handovers SET signed_by_client_name = 'Forged' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'backdating signed_at on signed handover',
          `UPDATE ludy_projects.project_handovers SET signed_at = now() - interval '7 days' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'tampering handover_date on signed handover',
          `UPDATE ludy_projects.project_handovers SET handover_date = DATE '2026-12-01' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'tampering client_name on signed handover',
          `UPDATE ludy_projects.project_handovers SET client_name = 'Forged Client' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'tampering handover_number on signed handover',
          `UPDATE ludy_projects.project_handovers SET handover_number = 'HO-FORGED-1' WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'reparenting project_id on signed handover to another valid non-template project',
          `UPDATE ludy_projects.project_handovers SET project_id = $3 WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId, privateProjectId],
        ],
        [
          'reverting status from signed to draft',
          `UPDATE ludy_projects.project_handovers SET status = 'draft', signed_at = NULL WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
        [
          'deleting signed handover in user context',
          `DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2`,
          [orgId, signedHandoverId],
        ],
      ] as const) {
        await c.query('SAVEPOINT sp_signed_immut');
        let errCode: string | undefined;
        try {
          await c.query(sql, [...params]);
        } catch (err) {
          errCode = (err as { code?: string }).code;
        }
        await c.query('ROLLBACK TO SAVEPOINT sp_signed_immut');
        expect(immutCodes.has(errCode ?? ''), `${label} must fail with 42501 or 23514 (got ${errCode ?? 'none'})`).toBe(true);
      }

      await c.query('ROLLBACK');
    });

    // Spoofing custom GUC ludy.org_purge outside ludy_kernel.org_purge CANNOT bypass signed-handover immutability
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SAVEPOINT sp_guc_bypass');
      let errCode: string | undefined;
      let errMessage = '';
      try {
        await c.query(`SELECT set_config('ludy.org_purge', $1, true)`, [orgId]);
        await c.query(`DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2`, [
          orgId,
          signedHandoverId,
        ]);
      } catch (err) {
        errCode = (err as { code?: string }).code;
        errMessage = (err as { message?: string }).message ?? '';
      }
      await c.query('ROLLBACK TO SAVEPOINT sp_guc_bypass');
      await c.query('ROLLBACK');
      expect(['42501', '23514']).toContain(errCode);
      expect(errMessage).toMatch(/PROJECT_HANDOVER_SIGNED_IMMUTABLE/);
    });
  });
});
