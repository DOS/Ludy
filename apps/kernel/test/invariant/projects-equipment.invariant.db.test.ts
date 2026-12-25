// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Projects Wave 43B Step 0 (#12883):
// Project Equipment, Machinery & Shared Tool Check-Out / Return Log
// (`ludy_projects.project_equipment_assets`, `ludy_projects.project_equipment_checkouts`,
// and `ludy_projects.project_equipment_photos`).
//
// Two-step pre-registration:
//   - Before Wave 43B Slice 1 lands the schema migration creating the three tables,
//     every test case probes `to_regclass(...)` for all three tables, verifies the
//     Projects prerequisite schema objects exist, and passes WITHOUT calling `it.skip`
//     (`Invariant suite (from base)` fails on any skipped invariant test).
//   - If only a subset of the three tables exists, every test fails loudly.
//   - As soon as Slice 1 creates all three tables, all 5 invariant pillars enforce
//     strictly against PostgreSQL 17 and the command Runtime:
//       1. Tenancy PK (org_id, id), ENABLE + FORCE RLS, agent_write_guard, RESTRICTIVE
//          policies, composite FKs, partial unique active-checkout index, G3 covering
//          btree FK indexes, exact NUMERIC money types, and pinned search_path.
//       2. Domain CHECK constraints (category, ownership_kind, asset/checkout status,
//          checkout/return conditions, photo kind, non-negative NUMERIC money and
//          rental_days bounds, 3-letter uppercase currency), uniqueness, cross-org and
//          cross-project FK rejection, and single-active-checkout integrity.
//       3. Cross-tenant isolation, unsealed refusal, and private-project visibility RLS.
//       4. `ludy_kernel.org_purge` full cleanup across all three tables with zero orphans
//          or FK violations.
//       5. Returned/lost_damaged timestamp and return-condition integrity, template-project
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

const WAVE43B_TABLES = [
  'ludy_projects.project_equipment_assets',
  'ludy_projects.project_equipment_checkouts',
  'ludy_projects.project_equipment_photos',
] as const;

const WAVE43B_PROJECT_SCOPED_TABLES = [
  'ludy_projects.project_equipment_checkouts',
  'ludy_projects.project_equipment_photos',
] as const;

const VALID_SHA256 = 'a'.repeat(64);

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

suite('invariant (#12883): Wave 43B project equipment assets, checkouts, and photos tenancy, RLS, active-checkout integrity, and org_purge', () => {
  const dbName = `ludy_inv_w43b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'https://issuer.w43b-inv.example.test',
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
        [WAVE43B_TABLES],
      );
      return Number(rows[0]?.count ?? 0);
    });
    anyTablePresent = presence > 0;
    allTablesPresent = presence === WAVE43B_TABLES.length;

    if (!allTablesPresent) return;

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave43B Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave43B')).orgId;

    await inviteAndJoin(orgId, owner, adminUser, 'admin');
    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an rieng tu 43B',
        visibility: 'private',
        ownerUserId: projOwner.id,
      })
    ).projectId;
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: member.id });
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: viewer.id });

    orgProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an cong khai 43B',
        visibility: 'org',
        budgetCurrency: 'VND',
      })
    ).projectId;

    otherOrgProjectId = (
      await exec<{ projectId: string }>(otherOrgId, otherOrgOwner, 'projects.project.create', {
        name: 'Du an Org B 43B',
        visibility: 'org',
      })
    ).projectId;

    templateProjectId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
         VALUES ($1, $2, 'Template 43B', $3, 'org', 'active', true)`,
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
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Owner 43B', 'member_vy', $3, $3)`,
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
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave43B', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave43B Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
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

  it('Pillar 1: pins tenancy PK, ENABLE + FORCE RLS, RESTRICTIVE policies, composite FKs, active-checkout unique index, G3 indexes, NUMERIC money types, and search_path', async () => {
    if (!anyTablePresent) {
      const prereqs = await admin(async (c) => {
        const { rows } = await c.query<{ ok: boolean }>(`
          SELECT (
            pg_catalog.to_regclass('ludy_projects.project') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_expense') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_kernel.tenant_member') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.project_visible(uuid,uuid)') IS NOT NULL
          ) AS ok
        `);
        return Boolean(rows[0]?.ok);
      });
      expect(prereqs, 'Wave 43B prerequisite Projects tables and helpers exist ahead of Slice 1').toBe(true);
      return;
    }
    expect(allTablesPresent, 'all three Wave 43B tables must land together').toBe(true);

    await admin(async (c) => {
      for (const fqTable of WAVE43B_TABLES) {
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
          pols.some((p) => p.policyname === 'briefing_sealed_closed' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL'),
          `${fqTable} briefing_sealed_closed`,
        ).toBe(true);
        expect(
          pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'SELECT' && (p.qual ?? '').includes('ctx_actor_type')),
          `${fqTable} user/system-only SELECT`,
        ).toBe(true);

        if ((WAVE43B_PROJECT_SCOPED_TABLES as readonly string[]).includes(fqTable)) {
          expect(
            pols.some((p) => p.policyname === 'project_visibility' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL'),
            `${fqTable} project_visibility`,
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

      // Composite FK target pins on project_equipment_checkouts
      const { rows: checkoutFks } = await c.query<{ target: string; cols: string[] }>(`
        SELECT co.confrelid::pg_catalog.regclass::text AS target,
               ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_equipment_checkouts'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project_equipment_assets'::pg_catalog.regclass,
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_expense'::pg_catalog.regclass,
             'ludy_kernel.tenant_member'::pg_catalog.regclass
           )
         ORDER BY 1, 2
      `);
      expect(checkoutFks, 'project_equipment_checkouts composite same-org FKs').toEqual(
        expect.arrayContaining([
          { target: 'ludy_kernel.tenant_member', cols: ['org_id', 'custodian_member_id'] },
          { target: 'ludy_projects.project', cols: ['org_id', 'project_id'] },
          { target: 'ludy_projects.project_equipment_assets', cols: ['org_id', 'asset_id'] },
          { target: 'ludy_projects.project_expense', cols: ['org_id', 'project_id', 'expense_id'] },
        ]),
      );

      // Composite FK target pins on project_equipment_photos
      const { rows: photoFks } = await c.query<{ target: string; cols: string[] }>(`
        SELECT co.confrelid::pg_catalog.regclass::text AS target,
               ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_equipment_photos'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_equipment_checkouts'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(photoFks, 'project_equipment_photos composite same-org same-project FKs').toEqual([
        { target: 'ludy_projects.project', cols: ['org_id', 'project_id'] },
        { target: 'ludy_projects.project_equipment_checkouts', cols: ['org_id', 'project_id', 'checkout_id'] },
      ]);

      // Zero cross-module FKs outside ludy_projects and ludy_kernel (G3)
      const { rows: crossModFks } = await c.query<{ rel: string; conname: string }>(
        `SELECT co.conrelid::pg_catalog.regclass::text AS rel, co.conname
           FROM pg_catalog.pg_constraint co
           JOIN pg_catalog.pg_class target ON target.oid = co.confrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
          WHERE co.conrelid = ANY($1::pg_catalog.regclass[])
            AND co.contype = 'f'
            AND ns.nspname NOT IN ('ludy_projects', 'ludy_kernel')`,
        [WAVE43B_TABLES],
      );
      expect(crossModFks, 'Wave 43B tables must not carry cross-module FKs (G3)').toEqual([]);

      // Partial unique active-checkout index: at most one status = 'checked_out' row per (org_id, asset_id)
      const { rows: activeUniqueIdx } = await c.query<{ indexname: string }>(`
        SELECT ic.relname AS indexname
          FROM pg_catalog.pg_index i
          JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
         WHERE i.indrelid = 'ludy_projects.project_equipment_checkouts'::pg_catalog.regclass
           AND i.indisunique
           AND i.indisvalid
           AND i.indisready
           AND i.indnkeyatts = 2
           AND i.indpred IS NOT NULL
           AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) IN (
             '(status = ''checked_out''::text)',
             'status = ''checked_out''::text'
           )
           AND ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
                  WHERE u.ord <= i.indnkeyatts
                  ORDER BY u.ord
               ) = ARRAY['org_id', 'asset_id']::text[]
      `);
      expect(
        activeUniqueIdx.length,
        'project_equipment_checkouts must enforce partial unique index on (org_id, asset_id) WHERE status = checked_out',
      ).toBeGreaterThanOrEqual(1);

      // Exact NUMERIC(18,2) money column type audit
      const { rows: moneyCols } = await c.query<{ rel: string; attname: string; typ: string }>(`
        SELECT a.attrelid::pg_catalog.regclass::text AS rel,
               a.attname,
               pg_catalog.format_type(a.atttypid, a.atttypmod) AS typ
          FROM pg_catalog.pg_attribute a
         WHERE NOT a.attisdropped
           AND (
             (
               a.attrelid = 'ludy_projects.project_equipment_assets'::pg_catalog.regclass
               AND a.attname = 'daily_rental_rate'
             )
             OR (
               a.attrelid = 'ludy_projects.project_equipment_checkouts'::pg_catalog.regclass
               AND a.attname IN ('daily_rental_rate', 'rental_total')
             )
           )
         ORDER BY 1, 2
      `);
      expect(moneyCols, 'Wave 43B money columns must use numeric(18,2)').toEqual([
        { rel: 'ludy_projects.project_equipment_assets', attname: 'daily_rental_rate', typ: 'numeric(18,2)' },
        { rel: 'ludy_projects.project_equipment_checkouts', attname: 'daily_rental_rate', typ: 'numeric(18,2)' },
        { rel: 'ludy_projects.project_equipment_checkouts', attname: 'rental_total', typ: 'numeric(18,2)' },
      ]);
    });
  });

  it('Pillar 2: enforces domain CHECKs, NUMERIC money bounds, uniqueness, cross-org/cross-project FK isolation, and single-active-checkout constraint', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 43B tables must land together').toBe(true);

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
        [WAVE43B_TABLES],
      );
      expect(badTypes, 'Wave 43B tables must not use float, money, or naive timestamp columns').toEqual([]);

      // Asset domain CHECK rejections (23514)
      for (const [label, category, ownershipKind, rate, currency, status] of [
        ['invalid category', 'heavy_crane', 'owned', '500000.00', 'VND', 'available'],
        ['invalid ownership_kind', 'machinery', 'leased', '500000.00', 'VND', 'available'],
        ['invalid status', 'machinery', 'owned', '500000.00', 'VND', 'broken'],
        ['negative daily_rental_rate', 'machinery', 'rented', '-1.00', 'VND', 'available'],
        ['lowercase currency', 'machinery', 'owned', '100000.00', 'vnd', 'available'],
        ['two-letter currency', 'machinery', 'owned', '100000.00', 'VN', 'available'],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_assets
               (org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
             VALUES ($1, $2, 'Invalid Asset', $3, $4, '', '', $5, $6, $7, '', $8)`,
            [orgId, `EQ-BAD-${randomUUID().slice(0, 6).toUpperCase()}`, category, ownershipKind, rate, currency, status, owner.id],
          ),
          `asset ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Seed valid asset #1 and verify duplicate (org_id, code) rejected with 23505
      const assetId1 = randomUUID();
      const assetId2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_assets
           (org_id, id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
         VALUES ($1, $2, 'EQ-001', 'May khoan be tong Bosch', 'power_tool', 'owned', 'SN-001', 'Bosch VN', '250000.00', 'VND', 'available', '', $3)`,
        [orgId, assetId1, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_assets
           (org_id, id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
         VALUES ($1, $2, 'EQ-002', 'May cat laze Leica', 'measuring', 'rented', 'SN-002', 'Leica VN', '400000.00', 'VND', 'available', '', $3)`,
        [orgId, assetId2, owner.id],
      );

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_assets
             (org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
           VALUES ($1, 'EQ-001', 'Duplicate Code Asset', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)`,
          [orgId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Checkout domain CHECK rejections (23514)
      for (const [label, status, checkoutCond, returnCond, rate, currency, days, total, returnedAt] of [
        ['invalid status', 'active', 'good', null, '250000.00', 'VND', 1, '250000.00', null],
        ['invalid checkout_condition', 'checked_out', 'broken', null, '250000.00', 'VND', 0, '0.00', null],
        ['invalid return_condition', 'returned', 'good', 'destroyed', '250000.00', 'VND', 1, '250000.00', '2026-12-25T10:00:00Z'],
        ['negative daily_rental_rate', 'checked_out', 'good', null, '-10.00', 'VND', 0, '0.00', null],
        ['negative rental_days', 'checked_out', 'good', null, '250000.00', 'VND', -1, '0.00', null],
        ['negative rental_total', 'checked_out', 'good', null, '250000.00', 'VND', 1, '-250000.00', null],
        ['lowercase currency', 'checked_out', 'good', null, '250000.00', 'usd', 0, '0.00', null],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_checkouts
               (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date, returned_at,
                checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
             VALUES ($1, $2, $3, $4, $5, 'Site Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', DATE '2026-12-27', $6,
                $7, $8, $9, $10, $11, $12, '', '', false, $13)`,
            [
              orgId,
              assetId1,
              orgProjectId,
              `EQC-BAD-${randomUUID().slice(0, 6).toUpperCase()}`,
              status,
              returnedAt,
              checkoutCond,
              returnCond,
              rate,
              currency,
              days,
              total,
              owner.id,
            ],
          ),
          `checkout ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Single-active-checkout integrity: active checkout #1 succeeds, concurrent active checkout #2 for SAME asset fails with 23505
      const activeCheckoutId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_checkouts
           (org_id, id, asset_id, project_id, checkout_number, status, custodian_member_id, custodian_name, checked_out_at, expected_return_date,
            checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
         VALUES ($1, $2, $3, $4, 'EQC-001', 'checked_out', $5, 'Site Engineer A', TIMESTAMPTZ '2026-12-24T08:00:00Z', DATE '2026-12-28',
            'good', '250000.00', 'VND', 0, '0.00', 'Dispatched to site A', '', false, $6)`,
        [orgId, activeCheckoutId, assetId1, orgProjectId, member.id, owner.id],
      );

      // Duplicate (org_id, project_id, checkout_number) fails with 23505 (using assetId2 so number uniqueness is tested cleanly)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date,
              checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-001', 'checked_out', 'Site Engineer B', TIMESTAMPTZ '2026-12-24T09:00:00Z', DATE '2026-12-28',
              'good', '400000.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, assetId2, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Double-booking the SAME asset (assetId1) as checked_out on another project MUST fail with 23505
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date,
              checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-DOUBLE-1', 'checked_out', 'Site Engineer B', TIMESTAMPTZ '2026-12-24T10:00:00Z', DATE '2026-12-29',
              'good', '250000.00', 'VND', 0, '0.00', 'Double booking probe', '', false, $4)`,
          [orgId, assetId1, privateProjectId, owner.id],
        ),
        'concurrent active checked_out row for same (org_id, asset_id) must fail with 23505',
      ).rejects.toMatchObject({ code: '23505' });

      // Historical returned checkout for the SAME assetId1 succeeds (proves partial unique index scopes only to checked_out)
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_checkouts
           (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date, returned_at,
            checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
         VALUES ($1, $2, $3, 'EQC-HIST-1', 'returned', 'Site Engineer A', TIMESTAMPTZ '2026-12-10T08:00:00Z', DATE '2026-12-12', TIMESTAMPTZ '2026-12-12T17:00:00Z',
            'good', 'good', '250000.00', 'VND', 2, '500000.00', 'Prior trip', 'Returned clean', false, $4)`,
        [orgId, assetId1, orgProjectId, owner.id],
      );

      // Active checkout for a DIFFERENT asset (assetId2) succeeds in the same org
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_checkouts
           (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date,
            checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
         VALUES ($1, $2, $3, 'EQC-002', 'checked_out', 'Site Engineer B', TIMESTAMPTZ '2026-12-24T11:00:00Z', DATE '2026-12-28',
            'fair', '400000.00', 'VND', 0, '0.00', '', '', false, $4)`,
        [orgId, assetId2, orgProjectId, owner.id],
      );

      // Cross-org and cross-project composite FK rejections (23503)
      const otherAssetId = randomUUID();
      const otherExpenseId = randomUUID();
      const privateExpenseId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_assets
           (org_id, id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
         VALUES ($1, $2, 'EQ-B01', 'Org B Asset', 'machinery', 'owned', '', '', '100000.00', 'VND', 'available', '', $3)`,
        [otherOrgId, otherAssetId, otherOrgOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_expense
           (org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency, billable, note, created_by)
         VALUES ($1, $2, $3, 'equipment', 'Org B rental expense', 'Vendor B', DATE '2026-12-24', '500000.0000', 'VND', false, '', $4)`,
        [otherOrgId, otherExpenseId, otherOrgProjectId, otherOrgOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_expense
           (org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency, billable, note, created_by)
         VALUES ($1, $2, $3, 'equipment', 'Private project expense', 'Vendor A', DATE '2026-12-24', '500000.0000', 'VND', false, '', $4)`,
        [orgId, privateExpenseId, privateProjectId, owner.id],
      );

      // Cross-org project_id rejected (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-XPROJ', 'returned', 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T12:00:00Z',
              'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, assetId1, otherOrgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org asset_id rejected (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-XASSET', 'returned', 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T12:00:00Z',
              'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, otherAssetId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org custodian_member_id rejected (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_member_id, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-XCUST', 'returned', $4, 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T12:00:00Z',
              'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $5)`,
          [orgId, assetId1, orgProjectId, otherOrgOwner.id, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org expense_id rejected (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, expense_id, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-XEXP-ORG', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T12:00:00Z',
              'good', 'good', '250000.00', 'VND', 2, '500000.00', $4, '', '', false, $5)`,
          [orgId, assetId1, orgProjectId, otherExpenseId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-project expense_id within same org rejected (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, expense_id, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-XEXP-PRJ', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T12:00:00Z',
              'good', 'good', '250000.00', 'VND', 2, '500000.00', $4, '', '', false, $5)`,
          [orgId, assetId1, orgProjectId, privateExpenseId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Photo CHECK constraints and cross-project composite FK rejections
      const badPhotoId = randomUUID();
      for (const [label, kind, storageKey, mimeType, byteSize, sha256] of [
        ['invalid kind', 'inspection', `projects/${orgId}/${badPhotoId}`, 'image/jpeg', 1024, VALID_SHA256],
        ['cross-org storage_key', 'checkout', `projects/${otherOrgId}/${badPhotoId}`, 'image/jpeg', 1024, VALID_SHA256],
        ['non-positive byte_size', 'checkout', `projects/${orgId}/${badPhotoId}`, 'image/jpeg', 0, VALID_SHA256],
        ['invalid sha256', 'return', `projects/${orgId}/${badPhotoId}`, 'image/jpeg', 1024, 'not-a-sha'],
        ['disallowed mime_type', 'damage', `projects/${orgId}/${badPhotoId}`, 'text/html', 1024, VALID_SHA256],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_photos
               (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'photo.jpg', $7, $8, $9, 'Invalid photo', $10)`,
            [orgId, badPhotoId, orgProjectId, activeCheckoutId, kind, storageKey, mimeType, byteSize, sha256, owner.id],
          ),
          `photo ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Cross-project checkout_id on photo rejected by composite FK (23503)
      const crossPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_photos
             (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
           VALUES ($1, $2, $3, $4, 'checkout', $5, 'photo.jpg', 'image/jpeg', 1024, $6, 'Wrong project', $7)`,
          [orgId, crossPhotoId, privateProjectId, activeCheckoutId, `projects/${orgId}/${crossPhotoId}`, VALID_SHA256, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
    });
  });

  it('Pillar 3: isolates unsealed connections, cross-tenant actors, and private-project outsiders via RLS', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 43B tables must land together').toBe(true);

    const seededAssetId = randomUUID();
    const seededCheckoutId = randomUUID();
    const seededPhotoId = randomUUID();

    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(owner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_assets
           (org_id, id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
         VALUES ($1, $2, 'EQ-PRIV-1', 'Private Generator', 'machinery', 'rented', 'SN-PRIV-1', 'Gen Co', '1500000.00', 'VND', 'checked_out', '', $3)`,
        [orgId, seededAssetId, owner.id],
      );
      await c.query('COMMIT');
    });

    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(projOwner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_checkouts
           (org_id, id, asset_id, project_id, checkout_number, status, custodian_member_id, custodian_name, checked_out_at, expected_return_date,
            checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
         VALUES ($1, $2, $3, $4, 'EQC-PRIV-1', 'checked_out', $5, 'Private Custodian', TIMESTAMPTZ '2026-12-24T08:00:00Z', DATE '2026-12-30',
            'good', '1500000.00', 'VND', 0, '0.00', 'Private site dispatch', '', false, $5)`,
        [orgId, seededCheckoutId, seededAssetId, privateProjectId, projOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_photos
           (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
         VALUES ($1, $2, $3, $4, 'checkout', $5, 'priv-checkout.jpg', 'image/jpeg', 2048, $6, 'Private checkout photo', $7)`,
        [orgId, seededPhotoId, privateProjectId, seededCheckoutId, `projects/${orgId}/${seededPhotoId}`, VALID_SHA256, projOwner.id],
      );
      await c.query('COMMIT');
    });

    // Unsealed ludy_app sees 0 rows across all 3 tables and fails INSERT with RLS 42501
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_tenant');
      for (const fqTable of WAVE43B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable}`);
        expect(Number(seen.rows[0]?.n ?? -1), `unsealed ludy_app reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_noctx_asset');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_assets
             (org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
           VALUES ($1, 'EQ-NOCTX', 'NoCtx', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)`,
          [orgId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_asset');

      await c.query('SAVEPOINT sp_noctx_checkout');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-NOCTX', 'returned', 'NoCtx', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
              'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, seededAssetId, privateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_checkout');

      await c.query('SAVEPOINT sp_noctx_photo');
      const noCtxPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_photos
             (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
           VALUES ($1, $2, $3, $4, 'checkout', $5, 'noctx.jpg', 'image/jpeg', 1024, $6, 'NoCtx', $7)`,
          [orgId, noCtxPhotoId, privateProjectId, seededCheckoutId, `projects/${orgId}/${noCtxPhotoId}`, VALID_SHA256, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_photo');
      await c.query('ROLLBACK');
    });

    // Cross-tenant Org B owner cannot SELECT, INSERT, UPDATE, or DELETE Org A rows across all three tables
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        otherOrgId,
        contextToken(otherOrgOwner.id, otherOrgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const fqTable of WAVE43B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
        expect(Number(seen.rows[0]?.n ?? -1), `Org B reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_xorg_asset');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_assets
             (org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
           VALUES ($1, 'EQ-HACK', 'Hack Asset', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)`,
          [orgId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_asset');

      await c.query('SAVEPOINT sp_xorg_checkout');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-HACK', 'returned', 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
              'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, seededAssetId, privateProjectId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_checkout');

      await c.query('SAVEPOINT sp_xorg_photo');
      const hackPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_photos
             (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
           VALUES ($1, $2, $3, $4, 'checkout', $5, 'hack.jpg', 'image/jpeg', 1024, $6, 'Hack', $7)`,
          [orgId, hackPhotoId, privateProjectId, seededCheckoutId, `projects/${orgId}/${hackPhotoId}`, VALID_SHA256, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_photo');

      expect((await c.query(`UPDATE ludy_projects.project_equipment_assets SET name = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededAssetId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE ludy_projects.project_equipment_checkouts SET checkout_note = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededCheckoutId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE ludy_projects.project_equipment_photos SET caption = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededPhotoId])).rowCount).toBe(0);

      expect((await c.query(`DELETE FROM ludy_projects.project_equipment_photos WHERE org_id = $1 AND id = $2`, [orgId, seededPhotoId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 AND id = $2`, [orgId, seededCheckoutId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`, [orgId, seededAssetId])).rowCount).toBe(0);

      await c.query('ROLLBACK');
    });

    // Org A private-project non-member outsider sees 0 rows of private-project checkouts and photos, and cannot write to them
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(outsider.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const [fqTable, id] of [
        ['ludy_projects.project_equipment_checkouts', seededCheckoutId],
        ['ludy_projects.project_equipment_photos', seededPhotoId],
      ] as const) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1 AND id = $2`, [orgId, id]);
        expect(Number(seen.rows[0]?.n ?? -1), `private outsider reads 0 from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_out_checkout');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
              checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-OUT-1', 'returned', 'Outsider', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
              'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, seededAssetId, privateProjectId, outsider.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_out_checkout');

      await c.query('SAVEPOINT sp_out_photo');
      const outPhotoId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_photos
             (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
           VALUES ($1, $2, $3, $4, 'checkout', $5, 'out.jpg', 'image/jpeg', 1024, $6, 'Outsider', $7)`,
          [orgId, outPhotoId, privateProjectId, seededCheckoutId, `projects/${orgId}/${outPhotoId}`, VALID_SHA256, outsider.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_out_photo');

      expect((await c.query(`UPDATE ludy_projects.project_equipment_checkouts SET checkout_note = 'bypass' WHERE org_id = $1 AND id = $2`, [orgId, seededCheckoutId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 AND id = $2`, [orgId, seededCheckoutId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE ludy_projects.project_equipment_photos SET caption = 'bypass' WHERE org_id = $1 AND id = $2`, [orgId, seededPhotoId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_equipment_photos WHERE org_id = $1 AND id = $2`, [orgId, seededPhotoId])).rowCount).toBe(0);
      await c.query('ROLLBACK');
    });

    // Positive control: invited private-project member and org admin can read private-project rows
    for (const allowedUser of [member, adminUser] as const) {
      await withRole(appUrl, async (c) => {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(allowedUser.id, orgId),
        ]);
        await c.query('SET LOCAL ROLE ludy_tenant');
        const seenCheckout = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 AND id = $2`,
          [orgId, seededCheckoutId],
        );
        const seenPhoto = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_equipment_photos WHERE org_id = $1 AND id = $2`,
          [orgId, seededPhotoId],
        );
        expect(Number(seenCheckout.rows[0]?.n ?? -1)).toBe(1);
        expect(Number(seenPhoto.rows[0]?.n ?? -1)).toBe(1);
        await c.query('ROLLBACK');
      });
    }
  });

  it('Pillar 4: deletes all three Wave 43B tables cleanly via ludy_kernel.org_purge with zero orphans', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 43B tables must land together').toBe(true);

    const purgeOwner = await createPerson('purge-owner-43b');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 43B')).orgId;
    const purgeProj = await exec<{ projectId: string }>(purgeOrgId, purgeOwner, 'projects.project.create', {
      name: 'Du an Purge 43B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    const assetId = randomUUID();
    const expenseId = randomUUID();
    const checkoutId = randomUUID();
    const photoId = randomUUID();
    const dayMs = 24 * 60 * 60 * 1000;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_assets
           (org_id, id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
         VALUES ($1, $2, 'EQ-P43B', 'Purge Crane', 'machinery', 'rented', 'SN-P43B', 'Rental VN', '2000000.00', 'VND', 'available', '', $3)`,
        [purgeOrgId, assetId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_expense
           (org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency, billable, note, created_by)
         VALUES ($1, $2, $3, 'equipment', 'Purge equipment rental', 'Rental VN', DATE '2026-12-24', '4000000.0000', 'VND', false, '', $4)`,
        [purgeOrgId, expenseId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_checkouts
           (org_id, id, asset_id, project_id, checkout_number, status, custodian_member_id, custodian_name, checked_out_at, expected_return_date, returned_at,
            checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, expense_id, checkout_note, return_note, tainted, created_by)
         VALUES ($1, $2, $3, $4, 'EQC-P43B', 'returned', $5, 'Purge Lead', TIMESTAMPTZ '2026-12-20T08:00:00Z', DATE '2026-12-22', TIMESTAMPTZ '2026-12-22T17:00:00Z',
            'good', 'good', '2000000.00', 'VND', 2, '4000000.00', $6, 'Dispatched', 'Returned OK', false, $5)`,
        [purgeOrgId, checkoutId, assetId, purgeProj.projectId, purgeOwner.id, expenseId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_photos
           (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
         VALUES ($1, $2, $3, $4, 'return', $5, 'purge-return.jpg', 'image/jpeg', 4096, $6, 'Purge return photo', $7)`,
        [purgeOrgId, photoId, purgeProj.projectId, checkoutId, `projects/${purgeOrgId}/${photoId}`, VALID_SHA256, purgeOwner.id],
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
      reason: 'Wave 43B Step 0 invariant purge check',
    });
    expect(purgeOutcome.kind).toBe('purged');

    await admin(async (c) => {
      for (const fqTable of WAVE43B_TABLES) {
        const { rows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [purgeOrgId]);
        expect(Number(rows[0]?.n ?? -1), `${fqTable} has 0 remaining rows after org_purge`).toBe(0);
      }
    });
  });

  it('Pillar 5: enforces returned/lost_damaged timestamp integrity, template-project guard, and agent isolation', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'all three Wave 43B tables must land together').toBe(true);

    const seedAssetId = randomUUID();
    const seedCheckoutId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_assets
           (org_id, id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
         VALUES ($1, $2, 'EQ-AGENT-SEED', 'Agent Probe Drill', 'power_tool', 'owned', '', '', '100000.00', 'VND', 'available', '', $3)`,
        [orgId, seedAssetId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_equipment_checkouts
           (org_id, id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
            checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
         VALUES ($1, $2, $3, $4, 'EQC-AGENT-SEED', 'returned', 'Lead', TIMESTAMPTZ '2026-12-20T08:00:00Z', TIMESTAMPTZ '2026-12-21T08:00:00Z',
            'good', 'good', '100000.00', 'VND', 1, '100000.00', '', '', false, $5)`,
        [orgId, seedCheckoutId, seedAssetId, orgProjectId, owner.id],
      );
    });

    // 1. Agent contexts (org_agent and member_vy) read 0 rows and are denied writes with 42501 across all 3 tables
    await withRole(workerUrl, async (c) => {
      for (const [label, fnName, agentId, runId] of [
        ['org_agent', 'enter_agent_context', orgAgentId, orgAgentRunId],
        ['member_vy', 'enter_member_vy_context', vyAgentId, vyRunId],
      ] as const) {
        await c.query('BEGIN');
        await c.query(`SELECT ludy_kernel.${fnName}($1::uuid, $2::uuid, $3::uuid)`, [orgId, agentId, runId]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        for (const fqTable of WAVE43B_TABLES) {
          const countRes = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
          expect(Number(countRes.rows[0]?.n ?? -1), `${label} reads 0 rows from ${fqTable}`).toBe(0);
        }

        await c.query('SAVEPOINT sp_agent_asset');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_assets
               (org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by)
             VALUES ($1, 'EQ-AI-1', 'Agent Asset', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)`,
            [orgId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_asset');

        await c.query('SAVEPOINT sp_agent_checkout');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_checkouts
               (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
                checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
             VALUES ($1, $2, $3, 'EQC-AI-1', 'checked_out', 'AI', TIMESTAMPTZ '2026-12-24T08:00:00Z',
                'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)`,
            [orgId, seedAssetId, orgProjectId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_checkout');

        await c.query('SAVEPOINT sp_agent_photo');
        const aiPhotoId = randomUUID();
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_photos
               (org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by)
             VALUES ($1, $2, $3, $4, 'checkout', $5, 'ai.jpg', 'image/jpeg', 1024, $6, 'Agent photo', $7)`,
            [orgId, aiPhotoId, orgProjectId, seedCheckoutId, `projects/${orgId}/${aiPhotoId}`, VALID_SHA256, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_photo');

        await c.query('ROLLBACK');
      }
    });

    // 2. Returned / lost_damaged timestamp integrity and template-project guard
    await admin(async (c) => {
      for (const [label, status, returnedAt, returnCondition] of [
        ['returned missing returned_at', 'returned', null, 'good'],
        ['returned missing return_condition', 'returned', '2026-12-25T10:00:00Z', null],
        ['returned before checked_out_at', 'returned', '2026-12-23T10:00:00Z', 'good'],
        ['lost_damaged missing returned_at', 'lost_damaged', null, 'damaged'],
        ['lost_damaged missing return_condition', 'lost_damaged', '2026-12-25T10:00:00Z', null],
        ['lost_damaged before checked_out_at', 'lost_damaged', '2026-12-23T10:00:00Z', 'damaged'],
        ['checked_out with premature returned_at', 'checked_out', '2026-12-25T10:00:00Z', null],
        ['checked_out with premature return_condition', 'checked_out', null, 'good'],
        ['cancelled with premature returned_at', 'cancelled', '2026-12-25T10:00:00Z', null],
        ['cancelled with premature return_condition', 'cancelled', null, 'good'],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_equipment_checkouts
               (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
                checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
             VALUES ($1, $2, $3, $4, $5, 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', $6,
                'good', $7, '100000.00', 'VND', 1, '100000.00', '', '', false, $8)`,
            [
              orgId,
              seedAssetId,
              orgProjectId,
              `EQC-TS-${randomUUID().slice(0, 6).toUpperCase()}`,
              status,
              returnedAt,
              returnCondition,
              owner.id,
            ],
          ),
          `${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Template project forbidden on equipment checkouts (PROJECT_TEMPLATE_FORBIDDEN, 23514)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
              checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by)
           VALUES ($1, $2, $3, 'EQC-TPL-1', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
              'good', '100000.00', 'VND', 0, '0.00', '', '', false, $4)`,
          [orgId, seedAssetId, templateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });
});
