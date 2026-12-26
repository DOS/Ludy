// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Projects Wave 44B Step 0 (#13006):
// Project Drawing & Document Revision Register
// (`ludy_projects.project_drawings` and `ludy_projects.project_drawing_revisions`).
//
// Two-step pre-registration:
//   - Before Wave 44B Slice 1 lands the schema migration creating both tables,
//     every test case probes `to_regclass(...)` for both tables, verifies the
//     Projects prerequisite schema objects exist, and passes WITHOUT calling `it.skip`
//     (`Invariant suite (from base)` fails on any skipped invariant test).
//   - If only one of the two tables exists, every test fails loudly.
//   - As soon as Slice 1 creates both tables, all 6 invariant pillars enforce
//     strictly against PostgreSQL 17 and the command Runtime:
//       1. Tenancy PK (org_id, id), ENABLE + FORCE RLS, agent_write_guard, RESTRICTIVE
//          policies (briefing_sealed_closed, project_visibility, user/system SELECT,
//          project_owner_write_allowed on INSERT/UPDATE/DELETE), composite FKs, partial
//          unique single-current IFC index, G3 covering btree FK indexes, and pinned
//          search_path.
//       2. Domain CHECK constraints (discipline, drawing status, revision status,
//          approval/supersede metadata, tenant-scoped storage_key, positive byte_size,
//          allowed mime_type, 64-hex sha256), uniqueness (exact + case-insensitive
//          revision_code), cross-org/cross-project FK isolation, and single-current IFC.
//       3. Cross-tenant isolation, unsealed refusal, private-project visibility RLS,
//          and direct SQL non-manager write refusal (project_owner_write_allowed).
//       4. `ludy_kernel.org_purge` full cleanup across both tables (including
//          approved_ifc and superseded revisions) with zero orphans or FK violations.
//       5. Approved IFC / superseded immutability (including anti-GUC-spoof guard),
//          template-project guard, agent isolation (org_agent and member_vy 0 rows +
//          42501 write refusal), and command-level RBAC / human-only write gate across
//          all 8 canonical Wave 44B commands.
//       6. Latest-only Client Portal isolation via `ludy_projects.portal_link_open_v2`:
//          exposes ONLY active `portal_visible = true` drawings' current `approved_ifc`
//          revision and leaks ZERO draft, in_review, superseded, hidden, archived,
//          sibling-project, cross-org, review_note secret, or raw storage_key data.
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

const WAVE44B_TABLES = [
  'ludy_projects.project_drawings',
  'ludy_projects.project_drawing_revisions',
] as const;

const WAVE44B_COMMANDS = [
  'projects.drawing.create',
  'projects.drawing.update',
  'projects.drawing.archive',
  'projects.drawing.delete',
  'projects.drawing_revision.create',
  'projects.drawing_revision.approve_ifc',
  'projects.drawing_revision.supersede',
  'projects.drawing_revision.delete',
] as const;

const VALID_SHA256 = 'a'.repeat(64);
const ALT_SHA256 = 'b'.repeat(64);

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

suite('invariant (#13006): Wave 44B project drawings & revisions tenancy, RLS, single-current IFC, immutability, Client Portal isolation, and org_purge', () => {
  const dbName = `ludy_inv_w44b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'https://issuer.w44b-inv.example.test',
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
        [WAVE44B_TABLES],
      );
      return Number(rows[0]?.count ?? 0);
    });
    anyTablePresent = presence > 0;
    allTablesPresent = presence === WAVE44B_TABLES.length;

    if (!allTablesPresent) return;

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave44B Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave44B')).orgId;

    await inviteAndJoin(orgId, owner, adminUser, 'admin');
    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an rieng tu 44B',
        visibility: 'private',
        ownerUserId: projOwner.id,
      })
    ).projectId;
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: member.id });
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: viewer.id });

    orgProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an cong khai 44B',
        visibility: 'org',
        budgetCurrency: 'VND',
      })
    ).projectId;

    otherOrgProjectId = (
      await exec<{ projectId: string }>(otherOrgId, otherOrgOwner, 'projects.project.create', {
        name: 'Du an Org B 44B',
        visibility: 'org',
      })
    ).projectId;

    templateProjectId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
         VALUES ($1, $2, 'Template 44B', $3, 'org', 'active', true)`,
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
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Owner 44B', 'member_vy', $3, $3)`,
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
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave44B', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave44B Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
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

  it('Pillar 1: pins tenancy PK, ENABLE + FORCE RLS, RESTRICTIVE policies, composite FKs, single-current unique index, G3 indexes, and search_path', async () => {
    if (!anyTablePresent) {
      const prereqs = await admin(async (c) => {
        const { rows } = await c.query<{ ok: boolean }>(`
          SELECT (
            pg_catalog.to_regclass('ludy_projects.project') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.portal_link') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.project_visible(uuid,uuid)') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.project_owner_write_allowed(uuid,uuid)') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.portal_link_open_v2(text,text)') IS NOT NULL
          ) AS ok
        `);
        return Boolean(rows[0]?.ok);
      });
      expect(prereqs, 'Wave 44B prerequisite Projects tables and helpers exist ahead of Slice 1').toBe(true);
      return;
    }
    expect(allTablesPresent, 'both Wave 44B tables must land together').toBe(true);

    await admin(async (c) => {
      for (const fqTable of WAVE44B_TABLES) {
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
          pols.some((p) => p.policyname === 'project_visibility' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL'),
          `${fqTable} project_visibility`,
        ).toBe(true);
        expect(
          pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'SELECT' && (p.qual ?? '').includes('ctx_actor_type')),
          `${fqTable} user/system-only SELECT`,
        ).toBe(true);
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

      // Composite FK target pins on project_drawings and project_drawing_revisions
      const { rows: drawingFks } = await c.query<{ target: string; cols: string[] }>(`
        SELECT co.confrelid::pg_catalog.regclass::text AS target,
               ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_drawings'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid = 'ludy_projects.project'::pg_catalog.regclass
      `);
      expect(drawingFks, 'project_drawings composite same-org FK to project').toEqual([
        { target: 'ludy_projects.project', cols: ['org_id', 'project_id'] },
      ]);

      const { rows: revisionFks } = await c.query<{ target: string; cols: string[] }>(`
        SELECT co.confrelid::pg_catalog.regclass::text AS target,
               ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_drawing_revisions'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_drawings'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(revisionFks, 'project_drawing_revisions composite same-org same-project FKs').toEqual([
        { target: 'ludy_projects.project', cols: ['org_id', 'project_id'] },
        { target: 'ludy_projects.project_drawings', cols: ['org_id', 'project_id', 'drawing_id'] },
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
        [WAVE44B_TABLES],
      );
      expect(crossModFks, 'Wave 44B tables must not carry cross-module FKs (G3)').toEqual([]);

      // Partial unique single-current IFC index: at most one is_current = true row per (org_id, drawing_id)
      const { rows: currentUniqueIdx } = await c.query<{ indexname: string }>(`
        SELECT ic.relname AS indexname
          FROM pg_catalog.pg_index i
          JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
         WHERE i.indrelid = 'ludy_projects.project_drawing_revisions'::pg_catalog.regclass
           AND i.indisunique
           AND i.indisvalid
           AND i.indisready
           AND i.indnkeyatts = 2
           AND i.indpred IS NOT NULL
           AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) IN (
             'is_current',
             '(is_current)',
             '(is_current = true)',
             'is_current = true'
           )
           AND ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
                  WHERE u.ord <= i.indnkeyatts
                  ORDER BY u.ord
               ) = ARRAY['org_id', 'drawing_id']::text[]
      `);
      expect(
        currentUniqueIdx.length,
        'project_drawing_revisions must enforce partial unique index on (org_id, drawing_id) WHERE is_current = true',
      ).toBeGreaterThanOrEqual(1);
    });
  });

  it('Pillar 2: enforces domain CHECKs, uniqueness, composite FK isolation, and single-current IFC constraint', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 44B tables must land together').toBe(true);

    await admin(async (c) => {
      // No float, money, or naive timestamp columns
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
        [WAVE44B_TABLES],
      );
      expect(badTypes, 'Wave 44B tables must not use float, money, or naive timestamp columns').toEqual([]);

      // project_drawings domain CHECK rejections (23514)
      for (const [label, drawingNumber, title, discipline, status] of [
        ['invalid discipline', 'DWG-BAD-1', 'Bad Disc', 'aerospace', 'active'],
        ['invalid status', 'DWG-BAD-2', 'Bad Status', 'architectural', 'deleted'],
        ['blank drawing_number', '   ', 'Blank Num', 'architectural', 'active'],
        ['blank title', 'DWG-BAD-3', '   ', 'architectural', 'active'],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_drawings
               (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, false, $7)`,
            [orgId, orgProjectId, drawingNumber, title, discipline, status, owner.id],
          ),
          `drawing ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Seed valid drawings and verify unique (org_id, project_id, drawing_number)
      const drawingId1 = randomUUID();
      const drawingId2 = randomUUID();
      const otherOrgDrawingId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, sheet_size, scale_label, description, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'A-101', 'Ground Floor Architectural Plan', 'architectural', 'A1', '1:100', 'Main sheet', 'active', false, $4)`,
        [orgId, drawingId1, orgProjectId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, sheet_size, scale_label, description, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'S-101', 'Foundation Framing Plan', 'structural', 'A1', '1:50', 'Structural sheet', 'active', false, $4)`,
        [orgId, drawingId2, orgProjectId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, sheet_size, scale_label, description, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'B-101', 'Org B Drawing', 'mep', 'A1', '1:100', '', 'active', false, $4)`,
        [otherOrgId, otherOrgDrawingId, otherOrgProjectId, otherOrgOwner.id],
      );

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawings
             (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
           VALUES ($1, $2, 'A-101', 'Duplicate Sheet', 'architectural', 'active', false, $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // project_drawing_revisions domain CHECK rejections (23514)
      for (const [label, status, isCurrent, storageOrgId, mimeType, byteSize, sha256, approvedBy, approvedAt, supersededAt] of [
        ['invalid status', 'published', false, orgId, 'application/pdf', 1024, VALID_SHA256, null, null, null],
        ['superseded with is_current = true', 'superseded', true, orgId, 'application/pdf', 1024, VALID_SHA256, owner.id, '2026-12-20T08:00:00Z', '2026-12-21T08:00:00Z'],
        ['draft with is_current = true', 'draft', true, orgId, 'application/pdf', 1024, VALID_SHA256, null, null, null],
        ['in_review with is_current = true', 'in_review', true, orgId, 'application/pdf', 1024, VALID_SHA256, null, null, null],
        ['approved_ifc missing approved_by', 'approved_ifc', false, orgId, 'application/pdf', 1024, VALID_SHA256, null, '2026-12-22T08:00:00Z', null],
        ['approved_ifc missing approved_at', 'approved_ifc', false, orgId, 'application/pdf', 1024, VALID_SHA256, owner.id, null, null],
        ['approved_ifc with superseded_at', 'approved_ifc', false, orgId, 'application/pdf', 1024, VALID_SHA256, owner.id, '2026-12-22T08:00:00Z', '2026-12-23T08:00:00Z'],
        ['superseded missing superseded_at', 'superseded', false, orgId, 'application/pdf', 1024, VALID_SHA256, owner.id, '2026-12-22T08:00:00Z', null],
        ['draft with premature approved_by/approved_at', 'draft', false, orgId, 'application/pdf', 1024, VALID_SHA256, owner.id, '2026-12-22T08:00:00Z', null],
        ['in_review with premature superseded_at', 'in_review', false, orgId, 'application/pdf', 1024, VALID_SHA256, null, null, '2026-12-22T08:00:00Z'],
        ['cross-org storage_key', 'draft', false, otherOrgId, 'application/pdf', 1024, VALID_SHA256, null, null, null],
        ['non-positive byte_size', 'draft', false, orgId, 'application/pdf', 0, VALID_SHA256, null, null, null],
        ['disallowed mime_type', 'draft', false, orgId, 'text/html', 1024, VALID_SHA256, null, null, null],
        ['invalid sha256', 'draft', false, orgId, 'application/pdf', 1024, 'not-a-sha', null, null, null],
      ] as const) {
        const revId = randomUUID();
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_drawing_revisions
               (org_id, id, project_id, drawing_id, revision_code, status, is_current,
                storage_key, filename, mime_type, byte_size, sha256,
                approved_by, approved_at, superseded_at, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sheet.pdf', $9, $10, $11, $12, $13, $14, $15)`,
            [
              orgId,
              revId,
              orgProjectId,
              drawingId1,
              `REV-BAD-${randomUUID().slice(0, 6).toUpperCase()}`,
              status,
              isCurrent,
              `projects/${storageOrgId}/${revId}`,
              mimeType,
              byteSize,
              sha256,
              approvedBy,
              approvedAt,
              supersededAt,
              owner.id,
            ],
          ),
          `revision ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Single-current IFC integrity: first current approved_ifc succeeds, second current approved_ifc on SAME drawing fails with 23505
      const curRev1 = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            change_summary, review_note, approved_by, approved_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-A', 'approved_ifc', true,
            $5, 'a101-reva.pdf', 'application/pdf', 4096, $6,
            'First IFC release', 'Internal check ok', $7, TIMESTAMPTZ '2026-12-24T08:00:00Z', $7)`,
        [orgId, curRev1, orgProjectId, drawingId1, `projects/${orgId}/${curRev1}`, VALID_SHA256, owner.id],
      );

      // Exact duplicate revision_code fails with 23505
      const dupCodeRev = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256, created_by)
           VALUES ($1, $2, $3, $4, 'REV-A', 'draft', false,
              $5, 'dup.pdf', 'application/pdf', 1024, $6, $7)`,
          [orgId, dupCodeRev, orgProjectId, drawingId1, `projects/${orgId}/${dupCodeRev}`, VALID_SHA256, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Case-insensitive duplicate revision_code fails with 23505 or 23514
      const ciDupRev = randomUUID();
      let ciErrCode: string | undefined;
      try {
        await c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256, created_by)
           VALUES ($1, $2, $3, $4, 'rev-a', 'draft', false,
              $5, 'dupci.pdf', 'application/pdf', 1024, $6, $7)`,
          [orgId, ciDupRev, orgProjectId, drawingId1, `projects/${orgId}/${ciDupRev}`, VALID_SHA256, owner.id],
        );
      } catch (err) {
        ciErrCode = (err as { code?: string }).code;
      }
      expect(['23505', '23514']).toContain(ciErrCode);

      // Second concurrent is_current = true on SAME drawingId1 MUST fail with 23505
      const curRev2 = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256,
              approved_by, approved_at, created_by)
           VALUES ($1, $2, $3, $4, 'REV-B', 'approved_ifc', true,
              $5, 'a101-revb.pdf', 'application/pdf', 4096, $6,
              $7, TIMESTAMPTZ '2026-12-25T08:00:00Z', $7)`,
          [orgId, curRev2, orgProjectId, drawingId1, `projects/${orgId}/${curRev2}`, VALID_SHA256, owner.id],
        ),
        'concurrent is_current = true revision on same (org_id, drawing_id) must fail with 23505',
      ).rejects.toMatchObject({ code: '23505' });

      // Historical superseded revision on SAME drawingId1 and current IFC on DIFFERENT drawingId2 both succeed
      const histRev = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, superseded_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-0', 'superseded', false,
            $5, 'a101-rev0.pdf', 'application/pdf', 3072, $6,
            $7, TIMESTAMPTZ '2026-12-10T08:00:00Z', TIMESTAMPTZ '2026-12-15T08:00:00Z', $7)`,
        [orgId, histRev, orgProjectId, drawingId1, `projects/${orgId}/${histRev}`, VALID_SHA256, owner.id],
      );

      const otherDwgRev = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-A', 'approved_ifc', true,
            $5, 's101-reva.pdf', 'application/pdf', 4096, $6,
            $7, TIMESTAMPTZ '2026-12-24T08:00:00Z', $7)`,
        [orgId, otherDwgRev, orgProjectId, drawingId2, `projects/${orgId}/${otherDwgRev}`, VALID_SHA256, owner.id],
      );

      // Cross-org and cross-project composite FK rejections (23503)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawings
             (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
           VALUES ($1, $2, 'X-101', 'Cross Org Project', 'architectural', 'active', false, $3)`,
          [orgId, otherOrgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      const xOrgRev = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256, created_by)
           VALUES ($1, $2, $3, $4, 'REV-XORG', 'draft', false,
              $5, 'xorg.pdf', 'application/pdf', 1024, $6, $7)`,
          [orgId, xOrgRev, orgProjectId, otherOrgDrawingId, `projects/${orgId}/${xOrgRev}`, VALID_SHA256, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      const xProjRev = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256, created_by)
           VALUES ($1, $2, $3, $4, 'REV-XPRJ', 'draft', false,
              $5, 'xprj.pdf', 'application/pdf', 1024, $6, $7)`,
          [orgId, xProjRev, privateProjectId, drawingId1, `projects/${orgId}/${xProjRev}`, VALID_SHA256, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
    });
  });

  it('Pillar 3: isolates unsealed connections, cross-tenant actors, private-project outsiders, and non-manager writers via RLS', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 44B tables must land together').toBe(true);

    const seededDrawingId = randomUUID();
    const seededRevId = randomUUID();

    // Positive control: project owner inserts drawing and draft revision on privateProjectId
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(projOwner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'PRIV-A-101', 'Private Floor Plan', 'architectural', 'active', false, $4)`,
        [orgId, seededDrawingId, privateProjectId, projOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256, change_summary, created_by)
         VALUES ($1, $2, $3, $4, 'REV-P1', 'draft', false,
            $5, 'priv-p1.pdf', 'application/pdf', 2048, $6, 'Draft 1', $7)`,
        [orgId, seededRevId, privateProjectId, seededDrawingId, `projects/${orgId}/${seededRevId}`, VALID_SHA256, projOwner.id],
      );
      await c.query('COMMIT');
    });

    // Unsealed ludy_app sees 0 rows across both tables and fails INSERT with RLS 42501
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_tenant');
      for (const fqTable of WAVE44B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable}`);
        expect(Number(seen.rows[0]?.n ?? -1), `unsealed ludy_app reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_noctx_dwg');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawings
             (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
           VALUES ($1, $2, 'NOCTX-1', 'NoCtx', 'architectural', 'active', false, $3)`,
          [orgId, privateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_dwg');

      await c.query('SAVEPOINT sp_noctx_rev');
      const noCtxRevId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256, created_by)
           VALUES ($1, $2, $3, $4, 'REV-NOCTX', 'draft', false,
              $5, 'noctx.pdf', 'application/pdf', 1024, $6, $7)`,
          [orgId, noCtxRevId, privateProjectId, seededDrawingId, `projects/${orgId}/${noCtxRevId}`, VALID_SHA256, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_rev');
      await c.query('ROLLBACK');
    });

    // Cross-tenant Org B owner cannot SELECT, INSERT, UPDATE, or DELETE Org A rows
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        otherOrgId,
        contextToken(otherOrgOwner.id, otherOrgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const fqTable of WAVE44B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
        expect(Number(seen.rows[0]?.n ?? -1), `Org B reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_xorg_dwg');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawings
             (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
           VALUES ($1, $2, 'HACK-1', 'Hack', 'architectural', 'active', false, $3)`,
          [orgId, privateProjectId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_dwg');

      await c.query('SAVEPOINT sp_xorg_rev');
      const hackRevId = randomUUID();
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawing_revisions
             (org_id, id, project_id, drawing_id, revision_code, status, is_current,
              storage_key, filename, mime_type, byte_size, sha256, created_by)
           VALUES ($1, $2, $3, $4, 'REV-HACK', 'draft', false,
              $5, 'hack.pdf', 'application/pdf', 1024, $6, $7)`,
          [orgId, hackRevId, privateProjectId, seededDrawingId, `projects/${orgId}/${hackRevId}`, VALID_SHA256, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_rev');

      expect((await c.query(`UPDATE ludy_projects.project_drawings SET title = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededDrawingId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE ludy_projects.project_drawing_revisions SET change_summary = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededRevId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2`, [orgId, seededRevId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2`, [orgId, seededDrawingId])).rowCount).toBe(0);
      await c.query('ROLLBACK');
    });

    // Org A private-project non-member outsider sees 0 rows and cannot write
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(outsider.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const [fqTable, id] of [
        ['ludy_projects.project_drawings', seededDrawingId],
        ['ludy_projects.project_drawing_revisions', seededRevId],
      ] as const) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1 AND id = $2`, [orgId, id]);
        expect(Number(seen.rows[0]?.n ?? -1), `private outsider reads 0 from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_out_dwg');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawings
             (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
           VALUES ($1, $2, 'OUT-1', 'Outsider', 'architectural', 'active', false, $3)`,
          [orgId, privateProjectId, outsider.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_out_dwg');
      await c.query('ROLLBACK');
    });

    // Plain project member and viewer CAN read private-project drawings/revisions, but CANNOT INSERT/UPDATE/DELETE (project_owner_write_allowed)
    for (const nonManager of [member, viewer] as const) {
      await withRole(appUrl, async (c) => {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(nonManager.id, orgId),
        ]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        const seenDwg = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2`,
          [orgId, seededDrawingId],
        );
        const seenRev = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2`,
          [orgId, seededRevId],
        );
        expect(Number(seenDwg.rows[0]?.n ?? -1)).toBe(1);
        expect(Number(seenRev.rows[0]?.n ?? -1)).toBe(1);

        await c.query('SAVEPOINT sp_nm_dwg');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_drawings
               (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
             VALUES ($1, $2, 'NM-1', 'NonManager', 'architectural', 'active', false, $3)`,
            [orgId, privateProjectId, nonManager.id],
          ),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
        await c.query('ROLLBACK TO SAVEPOINT sp_nm_dwg');

        await c.query('SAVEPOINT sp_nm_rev');
        const nmRevId = randomUUID();
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_drawing_revisions
               (org_id, id, project_id, drawing_id, revision_code, status, is_current,
                storage_key, filename, mime_type, byte_size, sha256, created_by)
             VALUES ($1, $2, $3, $4, 'REV-NM', 'draft', false,
                $5, 'nm.pdf', 'application/pdf', 1024, $6, $7)`,
            [orgId, nmRevId, privateProjectId, seededDrawingId, `projects/${orgId}/${nmRevId}`, VALID_SHA256, nonManager.id],
          ),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
        await c.query('ROLLBACK TO SAVEPOINT sp_nm_rev');

        expect((await c.query(`UPDATE ludy_projects.project_drawings SET title = 'nm-edit' WHERE org_id = $1 AND id = $2`, [orgId, seededDrawingId])).rowCount).toBe(0);
        expect((await c.query(`UPDATE ludy_projects.project_drawing_revisions SET change_summary = 'nm-edit' WHERE org_id = $1 AND id = $2`, [orgId, seededRevId])).rowCount).toBe(0);
        expect((await c.query(`DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2`, [orgId, seededRevId])).rowCount).toBe(0);
        expect((await c.query(`DELETE FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2`, [orgId, seededDrawingId])).rowCount).toBe(0);
        await c.query('ROLLBACK');
      });
    }

    // Positive control: org admin can read and update private-project drawing
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(adminUser.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      const upd = await c.query(
        `UPDATE ludy_projects.project_drawings SET description = 'admin-ok' WHERE org_id = $1 AND id = $2`,
        [orgId, seededDrawingId],
      );
      expect(upd.rowCount).toBe(1);
      await c.query('ROLLBACK');
    });
  });

  it('Pillar 4: deletes both Wave 44B tables cleanly via ludy_kernel.org_purge (including approved_ifc and superseded revisions) with zero orphans', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 44B tables must land together').toBe(true);

    const purgeOwner = await createPerson('purge-owner-44b');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 44B')).orgId;
    const purgeProj = await exec<{ projectId: string }>(purgeOrgId, purgeOwner, 'projects.project.create', {
      name: 'Du an Purge 44B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    const drawingId = randomUUID();
    const supRevId = randomUUID();
    const ifcRevId = randomUUID();
    const draftRevId = randomUUID();
    const dayMs = 24 * 60 * 60 * 1000;

    const supBlobKey = `projects/${purgeOrgId}/${supRevId}`;
    const ifcBlobKey = `projects/${purgeOrgId}/${ifcRevId}`;
    const draftBlobKey = `projects/${purgeOrgId}/${draftRevId}`;
    for (const key of [supBlobKey, ifcBlobKey, draftBlobKey]) {
      await store.put(key, new Uint8Array([1, 2, 3, 4]));
    }

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'P-101', 'Purge IFC Drawing', 'structural', 'active', true, $4)`,
        [purgeOrgId, drawingId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, superseded_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-A', 'superseded', false,
            $5, 'purge-reva.pdf', 'application/pdf', 2048, $6,
            $7, now() - interval '3 hours', now() - interval '2 hours', $7)`,
        [purgeOrgId, supRevId, purgeProj.projectId, drawingId, supBlobKey, VALID_SHA256, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-B', 'approved_ifc', true,
            $5, 'purge-revb.pdf', 'application/pdf', 4096, $6,
            $7, now() - interval '2 hours', $7)`,
        [purgeOrgId, ifcRevId, purgeProj.projectId, drawingId, ifcBlobKey, VALID_SHA256, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256, created_by)
         VALUES ($1, $2, $3, $4, 'REV-C', 'draft', false,
            $5, 'purge-revc.pdf', 'application/pdf', 1024, $6, $7)`,
        [purgeOrgId, draftRevId, purgeProj.projectId, drawingId, draftBlobKey, VALID_SHA256, purgeOwner.id],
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
      reason: 'Wave 44B Step 0 invariant purge check',
    });
    expect(purgeOutcome.kind).toBe('purged');

    await admin(async (c) => {
      for (const fqTable of WAVE44B_TABLES) {
        const { rows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [purgeOrgId]);
        expect(Number(rows[0]?.n ?? -1), `${fqTable} has 0 remaining rows after org_purge`).toBe(0);
      }
    });

    for (const key of [supBlobKey, ifcBlobKey, draftBlobKey]) {
      expect(store.blobs.has(key), `org_purge must delete drawing revision blob ${key}`).toBe(false);
    }
  });

  it('Pillar 5: enforces approved/superseded immutability, template guard, agent isolation, and human-only command RBAC', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 44B tables must land together').toBe(true);

    const seedDrawingId = randomUUID();
    const seedSupRevId = randomUUID();
    const seedIfcRevId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'IMM-101', 'Immutability & Agent Probe Sheet', 'architectural', 'active', false, $4)`,
        [orgId, seedDrawingId, orgProjectId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, superseded_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-S0', 'superseded', false,
            $5, 'imm-s0.pdf', 'application/pdf', 2048, $6,
            $7, now() - interval '3 hours', now() - interval '2 hours', $7)`,
        [orgId, seedSupRevId, orgProjectId, seedDrawingId, `projects/${orgId}/${seedSupRevId}`, VALID_SHA256, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, created_by)
         VALUES ($1, $2, $3, $4, 'REV-S1', 'approved_ifc', true,
            $5, 'imm-s1.pdf', 'application/pdf', 4096, $6,
            $7, now() - interval '1 hour', $7)`,
        [orgId, seedIfcRevId, orgProjectId, seedDrawingId, `projects/${orgId}/${seedIfcRevId}`, VALID_SHA256, owner.id],
      );
    });

    // 1. Agent contexts (org_agent and member_vy) read 0 rows and are denied writes with 42501 across both tables
    await withRole(workerUrl, async (c) => {
      for (const [label, fnName, agentId, runId] of [
        ['org_agent', 'enter_agent_context', orgAgentId, orgAgentRunId],
        ['member_vy', 'enter_member_vy_context', vyAgentId, vyRunId],
      ] as const) {
        await c.query('BEGIN');
        await c.query(`SELECT ludy_kernel.${fnName}($1::uuid, $2::uuid, $3::uuid)`, [orgId, agentId, runId]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        for (const fqTable of WAVE44B_TABLES) {
          const countRes = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
          expect(Number(countRes.rows[0]?.n ?? -1), `${label} reads 0 rows from ${fqTable}`).toBe(0);
        }

        await c.query('SAVEPOINT sp_agent_dwg');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_drawings
               (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
             VALUES ($1, $2, 'AI-101', 'Agent Drawing', 'architectural', 'active', false, $3)`,
            [orgId, orgProjectId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_dwg');

        await c.query('SAVEPOINT sp_agent_rev');
        const aiRevId = randomUUID();
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_drawing_revisions
               (org_id, id, project_id, drawing_id, revision_code, status, is_current,
                storage_key, filename, mime_type, byte_size, sha256, created_by)
             VALUES ($1, $2, $3, $4, 'REV-AI', 'draft', false,
                $5, 'ai.pdf', 'application/pdf', 1024, $6, $7)`,
            [orgId, aiRevId, orgProjectId, seedDrawingId, `projects/${orgId}/${aiRevId}`, VALID_SHA256, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_rev');

        await c.query('ROLLBACK');
      }
    });

    // 2. Approved IFC and superseded revision immutability in tenant user context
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
          'tampering storage_key on approved_ifc revision',
          `UPDATE ludy_projects.project_drawing_revisions SET storage_key = $3 WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId, `projects/${orgId}/tampered`],
        ],
        [
          'tampering filename on approved_ifc revision',
          `UPDATE ludy_projects.project_drawing_revisions SET filename = 'forged.pdf' WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId],
        ],
        [
          'tampering sha256 on approved_ifc revision',
          `UPDATE ludy_projects.project_drawing_revisions SET sha256 = $3 WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId, ALT_SHA256],
        ],
        [
          'tampering revision_code on approved_ifc revision',
          `UPDATE ludy_projects.project_drawing_revisions SET revision_code = 'REV-FORGED' WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId],
        ],
        [
          'tampering approved_by on approved_ifc revision',
          `UPDATE ludy_projects.project_drawing_revisions SET approved_by = $3 WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId, adminUser.id],
        ],
        [
          'backdating approved_at on approved_ifc revision',
          `UPDATE ludy_projects.project_drawing_revisions SET approved_at = now() - interval '7 days' WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId],
        ],
        [
          'reverting approved_ifc status back to draft',
          `UPDATE ludy_projects.project_drawing_revisions SET status = 'draft', is_current = false, approved_by = NULL, approved_at = NULL WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId],
        ],
        [
          'deleting approved_ifc revision in user context',
          `DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2`,
          [orgId, seedIfcRevId],
        ],
        [
          'tampering filename on superseded revision',
          `UPDATE ludy_projects.project_drawing_revisions SET filename = 'forged-sup.pdf' WHERE org_id = $1 AND id = $2`,
          [orgId, seedSupRevId],
        ],
        [
          're-activating superseded revision to approved_ifc',
          `UPDATE ludy_projects.project_drawing_revisions SET status = 'approved_ifc', superseded_at = NULL WHERE org_id = $1 AND id = $2`,
          [orgId, seedSupRevId],
        ],
        [
          'deleting superseded revision in user context',
          `DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2`,
          [orgId, seedSupRevId],
        ],
      ] as const) {
        await c.query('SAVEPOINT sp_rev_immut');
        let errCode: string | undefined;
        try {
          await c.query(sql, [...params]);
        } catch (err) {
          errCode = (err as { code?: string }).code;
        }
        await c.query('ROLLBACK TO SAVEPOINT sp_rev_immut');
        expect(immutCodes.has(errCode ?? ''), `${label} must fail with 42501 or 23514 (got ${errCode ?? 'none'})`).toBe(true);
      }

      // Positive control: controlled transition approved_ifc -> superseded (is_current = false, superseded_at = now()) succeeds
      const supersededUpd = await c.query(
        `UPDATE ludy_projects.project_drawing_revisions
            SET status = 'superseded', is_current = false, superseded_at = now()
          WHERE org_id = $1 AND id = $2`,
        [orgId, seedIfcRevId],
      );
      expect(supersededUpd.rowCount).toBe(1);
      await c.query('ROLLBACK');
    });

    // 3. Spoofing custom GUC ludy.org_purge outside ludy_kernel.org_purge CANNOT bypass approved_ifc immutability
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SAVEPOINT sp_guc_bypass');
      let errCode: string | undefined;
      try {
        await c.query(`SELECT set_config('ludy.org_purge', $1, true)`, [orgId]);
        await c.query(`DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2`, [
          orgId,
          seedIfcRevId,
        ]);
      } catch (err) {
        errCode = (err as { code?: string }).code;
      }
      await c.query('ROLLBACK TO SAVEPOINT sp_guc_bypass');
      await c.query('ROLLBACK');
      expect(['42501', '23514']).toContain(errCode);
    });

    // 4. Template project forbidden on project_drawings (23514)
    await admin(async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_drawings
             (org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
           VALUES ($1, $2, 'TPL-101', 'Template Drawing', 'architectural', 'active', false, $3)`,
          [orgId, templateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    // 5. Command-level RBAC and human-only write gate across all 8 canonical Wave 44B commands (plus any additional projects.drawing* commands)
    const allowedHumanRoles = new Set(['owner', 'admin', 'member']);
    const byName = new Map(projectsCommands.map((cmd) => [cmd.name, cmd]));
    const drawingCommands = projectsCommands.filter((cmd) => /^projects\.drawing(_revision)?\./.test(cmd.name));
    const namesToAudit = new Set<string>([...WAVE44B_COMMANDS, ...drawingCommands.map((cmd) => cmd.name)]);

    for (const cmdName of namesToAudit) {
      const def = byName.get(cmdName);
      expect(def, `${cmdName} must be registered in projectsCommands once Wave 44B tables exist`).toBeDefined();
      if (!def) continue;
      expect(Array.isArray(def.access) && def.access.length > 0, `${cmdName} must use a non-empty human role list`).toBe(true);
      if (Array.isArray(def.access)) {
        expect(def.access.includes('viewer'), `${cmdName} must exclude viewer role`).toBe(false);
        for (const role of def.access) {
          expect(allowedHumanRoles.has(role), `${cmdName} access role ${role} must be owner/admin/member`).toBe(true);
        }
      }
      expect(def.permission, `${cmdName} must not declare a permission override`).toBeUndefined();
      expect(def.agent, `${cmdName} must not allow org-chart agent execution`).toBeUndefined();
      expect(def.memberVy, `${cmdName} must not allow member_vy execution`).toBeUndefined();
      expect(def.extension, `${cmdName} must not allow extension token execution`).toBeUndefined();
      expect(def.mcp, `${cmdName} must not allow MCP grant execution`).toBeUndefined();
      expect(def.bot, `${cmdName} must not allow bot execution`).toBeUndefined();
      expect(def.partner, `${cmdName} must not allow partner grant execution`).toBeUndefined();
    }
  });

  it('Pillar 6: enforces latest-only Client Portal IFC isolation via ludy_projects.portal_link_open_v2', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 44B tables must land together').toBe(true);

    const portalProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an Portal Drawings 44B',
        visibility: 'org',
      })
    ).projectId;

    const dwgVisibleId = randomUUID();
    const dwgHiddenId = randomUUID();
    const dwgNoIfcId = randomUUID();
    const dwgArchivedId = randomUUID();
    const dwgSiblingId = randomUUID();
    const dwgOtherOrgId = randomUUID();

    const revSupId = randomUUID();
    const revCurrentIfcId = randomUUID();
    const revDraftId = randomUUID();
    const revReviewId = randomUUID();
    const revHiddenIfcId = randomUUID();
    const revNoIfcDraftId = randomUUID();
    const revArchivedIfcId = randomUUID();
    const revSiblingIfcId = randomUUID();
    const revOtherOrgIfcId = randomUUID();

    const tokenHash = 'e'.repeat(64);
    const portalLinkId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
         VALUES ($1, $2, $3, 'Wave 44B Drawings Portal', $4, now() + interval '7 days', $5)`,
        [orgId, portalLinkId, portalProjectId, tokenHash, owner.id],
      );

      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, sheet_size, scale_label, description, status, portal_visible, created_by)
         VALUES
           ($1, $2, $3, 'PORTAL-A-01', 'Published IFC Floor Plan', 'architectural', 'A1', '1:100', 'Public IFC sheet', 'active', true, $4),
           ($1, $5, $3, 'PORTAL-HIDDEN-02', 'Hidden MEP Sheet', 'mep', 'A2', '1:50', 'Internal only', 'active', false, $4),
           ($1, $6, $3, 'PORTAL-NOIFC-03', 'Unapproved Draft Sheet', 'interior', 'A3', '1:25', 'Draft only', 'active', true, $4),
           ($1, $7, $3, 'PORTAL-ARCH-04', 'Archived Civil Sheet', 'civil', 'A1', '1:200', 'Archived', 'archived', true, $4),
           ($1, $8, $9, 'SIBLING-A-05', 'Sibling Project Sheet', 'structural', 'A1', '1:100', 'Other project', 'active', true, $4),
           ($10, $11, $12, 'ORGB-A-06', 'Other Org Sheet', 'shop_drawing', 'A1', '1:20', 'Other org', 'active', true, $13)`,
        [
          orgId,
          dwgVisibleId,
          portalProjectId,
          owner.id,
          dwgHiddenId,
          dwgNoIfcId,
          dwgArchivedId,
          dwgSiblingId,
          orgProjectId,
          otherOrgId,
          dwgOtherOrgId,
          otherOrgProjectId,
          otherOrgOwner.id,
        ],
      );

      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            change_summary, review_note, approved_by, approved_at, superseded_at, created_by)
         VALUES
           ($1, $2, $3, $4, 'REV-SUP', 'superseded', false,
            $5, 'sup.pdf', 'application/pdf', 2048, $6, 'Superseded IFC', 'INTERNAL_SECRET_SUP', $7, TIMESTAMPTZ '2026-12-20T08:00:00Z', TIMESTAMPTZ '2026-12-22T08:00:00Z', $7),
           ($1, $8, $3, $4, 'REV-IFC-CUR', 'approved_ifc', true,
            $9, 'ifc-cur.pdf', 'application/pdf', 4096, $6, 'Issued for construction', 'INTERNAL_SECRET_IFC', $7, TIMESTAMPTZ '2026-12-22T08:00:00Z', NULL, $7),
           ($1, $10, $3, $4, 'REV-DRF', 'draft', false,
            $11, 'drf.pdf', 'application/pdf', 1024, $6, 'Work in progress', 'INTERNAL_SECRET_DRF', NULL, NULL, NULL, $7),
           ($1, $12, $3, $4, 'REV-REV', 'in_review', false,
            $13, 'rev.pdf', 'application/pdf', 1024, $6, 'Under internal review', 'INTERNAL_SECRET_REV', NULL, NULL, NULL, $7)`,
        [
          orgId,
          revSupId,
          portalProjectId,
          dwgVisibleId,
          `projects/${orgId}/${revSupId}`,
          VALID_SHA256,
          owner.id,
          revCurrentIfcId,
          `projects/${orgId}/${revCurrentIfcId}`,
          revDraftId,
          `projects/${orgId}/${revDraftId}`,
          revReviewId,
          `projects/${orgId}/${revReviewId}`,
        ],
      );

      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            change_summary, review_note, approved_by, approved_at, created_by)
         VALUES
           ($1, $2, $3, $4, 'REV-HID', 'approved_ifc', true,
            $5, 'hid.pdf', 'application/pdf', 2048, $6, 'Hidden IFC', 'INTERNAL_SECRET_HID', $7, TIMESTAMPTZ '2026-12-22T08:00:00Z', $7),
           ($1, $8, $3, $9, 'REV-NOIFC', 'draft', false,
            $10, 'noifc.pdf', 'application/pdf', 2048, $6, 'No IFC', 'INTERNAL_SECRET_NOIFC', NULL, NULL, $7),
           ($1, $11, $3, $12, 'REV-ARCH', 'approved_ifc', true,
            $13, 'arch.pdf', 'application/pdf', 2048, $6, 'Archived IFC', 'INTERNAL_SECRET_ARCH', $7, TIMESTAMPTZ '2026-12-22T08:00:00Z', $7),
           ($1, $14, $15, $16, 'REV-SIB', 'approved_ifc', true,
            $17, 'sib.pdf', 'application/pdf', 2048, $6, 'Sibling IFC', 'INTERNAL_SECRET_SIB', $7, TIMESTAMPTZ '2026-12-22T08:00:00Z', $7),
           ($18, $19, $20, $21, 'REV-ORGB', 'approved_ifc', true,
            $22, 'orgb.pdf', 'application/pdf', 2048, $6, 'Org B IFC', 'INTERNAL_SECRET_ORGB', $23, TIMESTAMPTZ '2026-12-22T08:00:00Z', $23)`,
        [
          orgId,
          revHiddenIfcId,
          portalProjectId,
          dwgHiddenId,
          `projects/${orgId}/${revHiddenIfcId}`,
          VALID_SHA256,
          owner.id,
          revNoIfcDraftId,
          dwgNoIfcId,
          `projects/${orgId}/${revNoIfcDraftId}`,
          revArchivedIfcId,
          dwgArchivedId,
          `projects/${orgId}/${revArchivedIfcId}`,
          revSiblingIfcId,
          orgProjectId,
          dwgSiblingId,
          `projects/${orgId}/${revSiblingIfcId}`,
          otherOrgId,
          revOtherOrgIfcId,
          otherOrgProjectId,
          dwgOtherOrgId,
          `projects/${otherOrgId}/${revOtherOrgIfcId}`,
          otherOrgOwner.id,
        ],
      );
    });

    const page = await withRole(appUrl, async (c) => {
      const res = await c.query<{ page: Record<string, unknown> }>(
        `SELECT page FROM ludy_projects.portal_link_open_v2($1::text, NULL::text)`,
        [tokenHash],
      );
      return res.rows[0]?.page;
    });

    expect(page, 'portal_link_open_v2 must return a portal page payload').toBeDefined();
    const drawings = page?.drawings;
    expect(Array.isArray(drawings), 'portal page.drawings must be an array').toBe(true);
    expect(drawings, 'portal page.drawings must contain ONLY the single active portal_visible drawing with current approved_ifc revision').toHaveLength(1);

    const drawingsJson = JSON.stringify(drawings);
    const fullPageJson = JSON.stringify(page);

    expect(drawingsJson).toContain('PORTAL-A-01');
    expect(drawingsJson).toContain('REV-IFC-CUR');
    expect(drawingsJson).toContain(revCurrentIfcId);

    for (const forbidden of [
      'REV-SUP',
      revSupId,
      'REV-DRF',
      revDraftId,
      'REV-REV',
      revReviewId,
      'PORTAL-HIDDEN-02',
      dwgHiddenId,
      revHiddenIfcId,
      'PORTAL-NOIFC-03',
      dwgNoIfcId,
      revNoIfcDraftId,
      'PORTAL-ARCH-04',
      dwgArchivedId,
      revArchivedIfcId,
      'SIBLING-A-05',
      dwgSiblingId,
      revSiblingIfcId,
      'ORGB-A-06',
      dwgOtherOrgId,
      revOtherOrgIfcId,
      'INTERNAL_SECRET_',
    ]) {
      expect(fullPageJson, `portal payload must never leak ${forbidden}`).not.toContain(forbidden);
    }

    for (const internalField of [`projects/${orgId}/`, `projects/${otherOrgId}/`, 'storage_key', 'storageKey', 'review_note', 'reviewNote']) {
      expect(drawingsJson, `portal drawings payload must never expose ${internalField}`).not.toContain(internalField);
    }
  });
});
