// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Projects Wave 45B Step 0 (#13133):
// Project RFI & Submittal Register + Ball-in-Court Client Portal Sign-Off
// (`ludy_projects.project_rfi_submittal` and `ludy_projects.project_rfi_submittal_entry`).
//
// Two-step pre-registration:
//   - Before Wave 45B Slice 1 lands the schema migration creating both tables,
//     every test case probes `to_regclass(...)` for both tables, verifies the
//     Projects prerequisite schema objects exist, and passes WITHOUT calling `it.skip`
//     (`Invariant suite (from base)` fails on any skipped invariant test).
//   - If only one of the two tables exists, every test fails loudly.
//   - As soon as Slice 1 creates both tables, all 6 invariant pillars enforce
//     strictly against PostgreSQL 17 and the command Runtime:
//       1. Tenancy PK (org_id, id), ENABLE + FORCE RLS, agent_write_guard, RESTRICTIVE
//          policies (briefing_sealed_closed, project_visibility, user/system SELECT),
//          append-only grants on project_rfi_submittal_entry (SELECT + INSERT only, zero
//          UPDATE/DELETE), composite FKs (project, project_rfi_submittal, optional
//          project_drawings / task / project_milestone), G3 covering btree FK indexes,
//          unique seq_no/code indexes, pinned search_path, and ludy_app-only SECURITY
//          DEFINER RPC `ludy_projects.portal_rfi_submittal_decide`.
//       2. Column type safety (no float/money/naive timestamp), domain CHECKs (kind,
//          ball_in_court, status, discipline, seq_no, portal_decision_allowed =>
//          portal_visible, closed/void checks, entry_kind, internal_note never
//          portal_visible, portal_decision forced tainted = true with decision and
//          external_actor_name), uniqueness, and cross-org/cross-project FK isolation.
//       3. Cross-tenant isolation, unsealed refusal, private-project visibility RLS,
//          and authorized member/admin positive controls.
//       4. `ludy_kernel.org_purge` full cleanup across both tables (including closed
//          and voided items plus portal_decision entries) with zero orphans or FK errors.
//       5. Append-only entry immutability (UPDATE/DELETE refused for tenant roles and
//          non-purge owner, including anti-GUC-spoof guard), closed/voided header
//          immutability and closed-parent entry insert guard, template-project guard,
//          agent isolation (org_agent and member_vy 0 rows + 42501 write refusal), and
//          command-level RBAC / human-only write gate across Wave 45B commands.
//       6. Client Portal visibility & sign-off gate enforcement via
//          `ludy_projects.portal_link_open_v2` and `ludy_projects.portal_rfi_submittal_decide`:
//          hides portal_visible = false / draft / void / sibling-project / cross-org items
//          and internal_note / hidden entries, rejects portal_decision_allowed = false /
//          closed / void / unverified-OTP decisions with zero mutations, and records a
//          tainted append-only portal_decision entry on eligible sign-off.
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

const WAVE45B_TABLES = [
  'ludy_projects.project_rfi_submittal',
  'ludy_projects.project_rfi_submittal_entry',
] as const;

const PORTAL_DECIDE_FN = 'ludy_projects.portal_rfi_submittal_decide(text,uuid,text,text,text,text,text)';

const WAVE45B_COMMANDS = [
  'projects.rfi_submittal.create',
  'projects.rfi_submittal.update',
  'projects.rfi_submittal.handoff',
  'projects.rfi_submittal.entry_add',
  'projects.rfi_submittal.close',
  'projects.rfi_submittal.void',
] as const;

const VALID_EMAIL_HASH = 'c'.repeat(64);
const ALT_EMAIL_HASH = 'f'.repeat(64);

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

suite('invariant (#13133): Wave 45B project RFI & submittal register tenancy, RLS, append-only entries, closed immutability, Client Portal sign-off, and org_purge', () => {
  const dbName = `ludy_inv_w45b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'https://issuer.w45b-inv.example.test',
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
        [WAVE45B_TABLES],
      );
      return Number(rows[0]?.count ?? 0);
    });
    anyTablePresent = presence > 0;
    allTablesPresent = presence === WAVE45B_TABLES.length;

    if (!allTablesPresent) return;

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave45B Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave45B')).orgId;

    await inviteAndJoin(orgId, owner, adminUser, 'admin');
    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an rieng tu 45B',
        visibility: 'private',
        ownerUserId: projOwner.id,
      })
    ).projectId;
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: member.id });

    orgProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an cong khai 45B',
        visibility: 'org',
        budgetCurrency: 'VND',
      })
    ).projectId;

    otherOrgProjectId = (
      await exec<{ projectId: string }>(otherOrgId, otherOrgOwner, 'projects.project.create', {
        name: 'Du an Org B 45B',
        visibility: 'org',
      })
    ).projectId;

    templateProjectId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
         VALUES ($1, $2, 'Template 45B', $3, 'org', 'active', true)`,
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
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Owner 45B', 'member_vy', $3, $3)`,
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
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave45B', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave45B Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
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

  it('Pillar 1: pins tenancy PK, ENABLE + FORCE RLS, RESTRICTIVE policies, append-only entry grants, composite FKs, G3 indexes, search_path, and portal decide definer ACL', async () => {
    if (!anyTablePresent) {
      const prereqs = await admin(async (c) => {
        const { rows } = await c.query<{ ok: boolean }>(`
          SELECT (
            pg_catalog.to_regclass('ludy_projects.project') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.portal_link') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_milestone') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_kernel.task') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.project_visible(uuid,uuid)') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.portal_link_open_v2(text,text)') IS NOT NULL
          ) AS ok
        `);
        return Boolean(rows[0]?.ok);
      });
      expect(prereqs, 'Wave 45B prerequisite Projects tables and helpers exist ahead of Slice 1').toBe(true);
      return;
    }
    expect(allTablesPresent, 'both Wave 45B tables must land together').toBe(true);

    await admin(async (c) => {
      for (const fqTable of WAVE45B_TABLES) {
        const tableName = fqTable.split('.')[1]!;
        const isEntry = tableName === 'project_rfi_submittal_entry';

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
          pols.some(
            (p) =>
              p.policyname === 'project_visibility' &&
              p.permissive === 'RESTRICTIVE' &&
              p.cmd === 'ALL' &&
              (p.qual ?? '').includes('project_visible') &&
              (p.with_check ?? '').includes('project_visible'),
          ),
          `${fqTable} project_visibility`,
        ).toBe(true);
        expect(
          pols.some(
            (p) =>
              p.permissive === 'RESTRICTIVE' &&
              p.cmd === 'SELECT' &&
              (p.qual ?? '').includes('ctx_actor_type') &&
              !(p.qual ?? '').includes("'agent'"),
          ),
          `${fqTable} user/system-only SELECT`,
        ).toBe(true);

        const { rows: privs } = await c.query<{
          sel: boolean;
          ins: boolean;
          upd: boolean;
          del: boolean;
          pub_any: boolean;
        }>(
          `SELECT pg_catalog.has_table_privilege('ludy_tenant', $1::pg_catalog.regclass, 'SELECT') AS sel,
                  pg_catalog.has_table_privilege('ludy_tenant', $1::pg_catalog.regclass, 'INSERT') AS ins,
                  pg_catalog.has_table_privilege('ludy_tenant', $1::pg_catalog.regclass, 'UPDATE') AS upd,
                  pg_catalog.has_table_privilege('ludy_tenant', $1::pg_catalog.regclass, 'DELETE') AS del,
                  pg_catalog.has_table_privilege('public', $1::pg_catalog.regclass, 'SELECT, INSERT, UPDATE, DELETE') AS pub_any`,
          [fqTable],
        );
        expect(privs, `${fqTable} ludy_tenant and PUBLIC table privileges`).toEqual([
          {
            sel: true,
            ins: true,
            upd: !isEntry,
            del: !isEntry,
            pub_any: false,
          },
        ]);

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
        expect(
          unpinnedTriggers,
          `${fqTable} trigger functions must set search_path = pg_catalog, pg_temp and revoke PUBLIC execute`,
        ).toEqual([]);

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

      // Composite FK target pins on project_rfi_submittal and project_rfi_submittal_entry
      const { rows: headerFks } = await c.query<{ target: string; cols: string[] }>(`
        SELECT co.confrelid::pg_catalog.regclass::text AS target,
               ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_rfi_submittal'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_drawings'::pg_catalog.regclass,
             'ludy_projects.project_milestone'::pg_catalog.regclass,
             'ludy_kernel.task'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(headerFks, 'project_rfi_submittal composite same-org / same-project FKs').toEqual([
        { target: 'ludy_kernel.task', cols: ['org_id', 'task_id'] },
        { target: 'ludy_projects.project', cols: ['org_id', 'project_id'] },
        { target: 'ludy_projects.project_drawings', cols: ['org_id', 'project_id', 'drawing_id'] },
        { target: 'ludy_projects.project_milestone', cols: ['org_id', 'project_id', 'milestone_id'] },
      ]);

      const { rows: entryFks } = await c.query<{ target: string; cols: string[] }>(`
        SELECT co.confrelid::pg_catalog.regclass::text AS target,
               ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_rfi_submittal_entry'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_rfi_submittal'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(entryFks, 'project_rfi_submittal_entry composite same-org same-project FKs').toEqual([
        { target: 'ludy_projects.project', cols: ['org_id', 'project_id'] },
        { target: 'ludy_projects.project_rfi_submittal', cols: ['org_id', 'project_id', 'rfi_submittal_id'] },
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
        [WAVE45B_TABLES],
      );
      expect(crossModFks, 'Wave 45B tables must not carry cross-module FKs (G3)').toEqual([]);

      // Unique (org_id, project_id, seq_no) and (org_id, project_id, code) indexes on project_rfi_submittal
      const { rows: uniqueIndexes } = await c.query<{ def: string }>(`
        SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS def
          FROM pg_catalog.pg_index i
         WHERE i.indrelid = 'ludy_projects.project_rfi_submittal'::pg_catalog.regclass
           AND i.indisunique
           AND i.indisvalid
           AND i.indisready
           AND i.indpred IS NULL
      `);
      expect(
        uniqueIndexes.some((r) => /org_id.*project_id.*seq_no/.test(r.def)),
        'project_rfi_submittal must carry unique index on (org_id, project_id, seq_no)',
      ).toBe(true);
      expect(
        uniqueIndexes.some((r) => /org_id.*project_id.*code/.test(r.def)),
        'project_rfi_submittal must carry unique index on (org_id, project_id, code)',
      ).toBe(true);

      // Client Portal sign-off RPC hardening: SECURITY DEFINER, search_path pinned, ludy_app-only EXECUTE
      const { rows: decideFn } = await c.query<{
        secdef: boolean;
        search_path_ok: boolean;
        app_exec: boolean;
        pub_exec: boolean;
        tenant_exec: boolean;
        worker_exec: boolean;
      }>(
        `SELECT p.prosecdef AS secdef,
                (p.proconfig IS NOT NULL AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig)) AS search_path_ok,
                pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
                pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = pg_catalog.to_regprocedure($1)`,
        [PORTAL_DECIDE_FN],
      );
      expect(decideFn, `${PORTAL_DECIDE_FN} SECURITY DEFINER, search_path, and ludy_app-only EXECUTE`).toEqual([
        {
          secdef: true,
          search_path_ok: true,
          app_exec: true,
          pub_exec: false,
          tenant_exec: false,
          worker_exec: false,
        },
      ]);
    });
  });

  it('Pillar 2: enforces column types, domain CHECKs, uniqueness, and composite FK isolation across both tables', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 45B tables must land together').toBe(true);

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
        [WAVE45B_TABLES],
      );
      expect(badTypes, 'Wave 45B tables must not use float, money, or naive timestamp columns').toEqual([]);

      // project_rfi_submittal domain CHECK rejections (23514)
      for (const [label, seqNo, code, kind, title, discipline, ballInCourt, status, portalVisible, portalDecisionAllowed] of [
        ['invalid kind', 901, 'RFI-BAD-1', 'change_order', 'Bad kind', 'architectural', 'internal', 'open', false, false],
        ['invalid ball_in_court', 902, 'RFI-BAD-2', 'rfi', 'Bad ball', 'architectural', 'vendor', 'open', false, false],
        ['invalid status', 903, 'RFI-BAD-3', 'rfi', 'Bad status', 'architectural', 'internal', 'archived', false, false],
        ['invalid discipline', 904, 'RFI-BAD-4', 'rfi', 'Bad disc', 'aerospace', 'internal', 'open', false, false],
        ['blank code', 905, '   ', 'rfi', 'Blank code', 'architectural', 'internal', 'open', false, false],
        ['blank title', 906, 'RFI-BAD-6', 'rfi', '   ', 'architectural', 'internal', 'open', false, false],
        ['non-positive seq_no', 0, 'RFI-BAD-7', 'rfi', 'Zero seq', 'architectural', 'internal', 'open', false, false],
        ['portal_decision_allowed without portal_visible', 908, 'RFI-BAD-8', 'submittal', 'Decision hidden', 'structural', 'client', 'open', false, true],
        ['closed with portal_decision_allowed = true', 909, 'RFI-BAD-9', 'submittal', 'Closed decision', 'structural', 'closed', 'closed', true, true],
        ['void with portal_decision_allowed = true', 910, 'RFI-BAD-10', 'submittal', 'Void decision', 'structural', 'closed', 'void', true, true],
        ['void without ball_in_court = closed', 911, 'RFI-BAD-11', 'rfi', 'Void open ball', 'mep', 'client', 'void', false, false],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_rfi_submittal
               (org_id, project_id, seq_no, code, kind, title, description, discipline,
                ball_in_court, status, portal_visible, portal_decision_allowed, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'Desc', $7, $8, $9, $10, $11, $12)`,
            [orgId, orgProjectId, seqNo, code, kind, title, discipline, ballInCourt, status, portalVisible, portalDecisionAllowed, owner.id],
          ),
          `project_rfi_submittal ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Seed valid items across Org A and Org B and verify uniqueness
      const rfiId1 = randomUUID();
      const subId1 = randomUUID();
      const otherOrgRfiId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal
           (org_id, id, project_id, seq_no, code, kind, title, description, discipline,
            ball_in_court, status, portal_visible, portal_decision_allowed, created_by)
         VALUES
           ($1, $2, $3, 1, 'RFI-001', 'rfi', 'Confirm rebar cover at column C4', 'Check structural detail', 'structural', 'consultant', 'open', true, false, $4),
           ($1, $5, $3, 2, 'SUB-001', 'submittal', 'Lobby tile sample submittal', 'Porcelain 600x600 matte', 'interior', 'client', 'open', true, true, $4),
           ($6, $7, $8, 1, 'RFI-001', 'rfi', 'Org B RFI', 'Org B question', 'mep', 'internal', 'open', false, false, $9)`,
        [orgId, rfiId1, orgProjectId, owner.id, subId1, otherOrgId, otherOrgRfiId, otherOrgProjectId, otherOrgOwner.id],
      );

      // Duplicate seq_no -> 23505
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 1, 'RFI-099', 'rfi', 'Dup seq', 'Desc', 'structural', 'internal', 'open', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Duplicate code -> 23505
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 99, 'RFI-001', 'rfi', 'Dup code', 'Desc', 'structural', 'internal', 'open', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Case-insensitive duplicate code -> 23505 or 23514
      let ciErrCode: string | undefined;
      try {
        await c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 100, 'rfi-001', 'rfi', 'Dup CI code', 'Desc', 'structural', 'internal', 'open', $3)`,
          [orgId, orgProjectId, owner.id],
        );
      } catch (err) {
        ciErrCode = (err as { code?: string }).code;
      }
      expect(['23505', '23514']).toContain(ciErrCode);

      // project_rfi_submittal_entry domain CHECK rejections (23514)
      for (const [label, entryKind, body, fromBall, toBall, decision, portalVisible, tainted, actorUserId, extName] of [
        ['invalid entry_kind', 'email_reply', 'Hello', null, null, null, false, false, owner.id, null],
        ['blank body', 'question', '   ', null, null, null, false, false, owner.id, null],
        ['invalid from_ball_in_court', 'handoff', 'Handoff', 'vendor', 'client', null, false, false, owner.id, null],
        ['invalid to_ball_in_court', 'handoff', 'Handoff', 'internal', 'vendor', null, false, false, owner.id, null],
        ['invalid decision', 'portal_decision', 'Looks ok', null, null, 'maybe', true, true, null, 'Client Rep'],
        ['internal_note marked portal_visible = true', 'internal_note', 'Secret cost note', null, null, null, true, false, owner.id, null],
        ['portal_decision with tainted = false', 'portal_decision', 'Approved', null, null, 'approved', true, false, null, 'Client Rep'],
        ['portal_decision missing decision', 'portal_decision', 'Approved', null, null, null, true, true, null, 'Client Rep'],
        ['portal_decision missing external_actor_name', 'portal_decision', 'Approved', null, null, 'approved', true, true, null, null],
        ['portal_decision blank external_actor_name', 'portal_decision', 'Approved', null, null, 'approved', true, true, null, '   '],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_rfi_submittal_entry
               (org_id, project_id, rfi_submittal_id, entry_kind, body,
                from_ball_in_court, to_ball_in_court, decision,
                portal_visible, tainted, actor_user_id, external_actor_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [orgId, orgProjectId, subId1, entryKind, body, fromBall, toBall, decision, portalVisible, tainted, actorUserId, extName],
          ),
          `project_rfi_submittal_entry ${label} must fail with 23514`,
        ).rejects.toMatchObject({ code: '23514' });
      }

      // Composite FK isolation rejections (23503) across project, rfi_submittal, drawing, milestone, and task
      const otherOrgDrawingId = randomUUID();
      const privateDrawingId = randomUUID();
      const otherOrgMilestoneId = randomUUID();
      const privateMilestoneId = randomUUID();
      const otherOrgTaskId = randomUUID();

      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES
           ($1, $2, $3, 'DWG-W45B-ORGB', 'Org B Drawing', 'structural', 'active', false, $4),
           ($5, $6, $7, 'DWG-W45B-PRIV', 'Priv Drawing', 'structural', 'active', false, $8)`,
        [otherOrgId, otherOrgDrawingId, otherOrgProjectId, otherOrgOwner.id, orgId, privateDrawingId, privateProjectId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_milestone (org_id, id, project_id, name, sort_key, created_by)
         VALUES
           ($1, $2, $3, 'Org B Milestone', 'a0', $4),
           ($5, $6, $7, 'Priv Milestone', 'a0', $8)`,
        [otherOrgId, otherOrgMilestoneId, otherOrgProjectId, otherOrgOwner.id, orgId, privateMilestoneId, privateProjectId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, created_by_id, status)
         VALUES ($1, $2, 'Org B Task', 'human', 'user', $3, 'todo')`,
        [otherOrgId, otherOrgTaskId, otherOrgOwner.id],
      );

      // Cross-org project_id
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 50, 'RFI-XORG', 'rfi', 'Cross Org', 'Desc', 'structural', 'internal', 'open', $3)`,
          [orgId, otherOrgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org drawing_id and cross-project drawing_id
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, drawing_id, created_by)
           VALUES ($1, $2, 51, 'RFI-XDWG-O', 'rfi', 'Cross Org Dwg', 'Desc', 'structural', 'internal', 'open', $3, $4)`,
          [orgId, orgProjectId, otherOrgDrawingId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, drawing_id, created_by)
           VALUES ($1, $2, 52, 'RFI-XDWG-P', 'rfi', 'Cross Proj Dwg', 'Desc', 'structural', 'internal', 'open', $3, $4)`,
          [orgId, orgProjectId, privateDrawingId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org milestone_id and cross-project milestone_id
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, milestone_id, created_by)
           VALUES ($1, $2, 53, 'RFI-XMS-O', 'rfi', 'Cross Org MS', 'Desc', 'structural', 'internal', 'open', $3, $4)`,
          [orgId, orgProjectId, otherOrgMilestoneId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, milestone_id, created_by)
           VALUES ($1, $2, 54, 'RFI-XMS-P', 'rfi', 'Cross Proj MS', 'Desc', 'structural', 'internal', 'open', $3, $4)`,
          [orgId, orgProjectId, privateMilestoneId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org task_id
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, task_id, created_by)
           VALUES ($1, $2, 55, 'RFI-XTASK-O', 'rfi', 'Cross Org Task', 'Desc', 'structural', 'internal', 'open', $3, $4)`,
          [orgId, orgProjectId, otherOrgTaskId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Cross-org and cross-project rfi_submittal_id on entry
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal_entry
             (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
           VALUES ($1, $2, $3, 'question', 'Cross org parent', false, false, $4)`,
          [orgId, orgProjectId, otherOrgRfiId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal_entry
             (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
           VALUES ($1, $2, $3, 'question', 'Cross project parent', false, false, $4)`,
          [orgId, privateProjectId, rfiId1, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
    });
  });

  it('Pillar 3: isolates unsealed connections, cross-tenant actors, and private-project outsiders via RLS while permitting authorized project members', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 45B tables must land together').toBe(true);

    const seededRfiId = randomUUID();
    const seededEntryId = randomUUID();

    // Positive control: invited project member inserts private-project RFI and entry
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(member.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal
           (org_id, id, project_id, seq_no, code, kind, title, description, discipline,
            ball_in_court, status, portal_visible, portal_decision_allowed, created_by)
         VALUES ($1, $2, $3, 1, 'RFI-PRIV-001', 'rfi', 'Private HVAC clearance RFI', 'Check beam soffit', 'mep',
                 'internal', 'open', false, false, $4)`,
        [orgId, seededRfiId, privateProjectId, member.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal_entry
           (org_id, id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
         VALUES ($1, $2, $3, $4, 'question', 'Initial private field question', false, false, $5)`,
        [orgId, seededEntryId, privateProjectId, seededRfiId, member.id],
      );
      await c.query('COMMIT');
    });

    // Unsealed ludy_app sees 0 rows across both tables and fails INSERT with RLS 42501
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_tenant');
      for (const fqTable of WAVE45B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable}`);
        expect(Number(seen.rows[0]?.n ?? -1), `unsealed ludy_app reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_noctx_rfi');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 2, 'RFI-NOCTX', 'rfi', 'NoCtx', 'Desc', 'mep', 'internal', 'open', $3)`,
          [orgId, privateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_rfi');

      await c.query('SAVEPOINT sp_noctx_entry');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal_entry
             (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
           VALUES ($1, $2, $3, 'question', 'NoCtx entry', false, false, $4)`,
          [orgId, privateProjectId, seededRfiId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_noctx_entry');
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

      for (const fqTable of WAVE45B_TABLES) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
        expect(Number(seen.rows[0]?.n ?? -1), `Org B reads 0 rows from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_xorg_rfi');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 3, 'RFI-HACK', 'rfi', 'Hack', 'Desc', 'mep', 'internal', 'open', $3)`,
          [orgId, privateProjectId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_rfi');

      await c.query('SAVEPOINT sp_xorg_entry');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal_entry
             (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
           VALUES ($1, $2, $3, 'question', 'Hack entry', false, false, $4)`,
          [orgId, privateProjectId, seededRfiId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_entry');

      expect((await c.query(`UPDATE ludy_projects.project_rfi_submittal SET title = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededRfiId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2`, [orgId, seededRfiId])).rowCount).toBe(0);

      await c.query('SAVEPOINT sp_xorg_entry_upd');
      await expect(
        c.query(`UPDATE ludy_projects.project_rfi_submittal_entry SET body = 'hijacked' WHERE org_id = $1 AND id = $2`, [orgId, seededEntryId]),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_entry_upd');

      await c.query('SAVEPOINT sp_xorg_entry_del');
      await expect(
        c.query(`DELETE FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND id = $2`, [orgId, seededEntryId]),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK TO SAVEPOINT sp_xorg_entry_del');
      await c.query('ROLLBACK');
    });

    // Org A private-project non-member outsider sees 0 rows and cannot INSERT/UPDATE/DELETE
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(outsider.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const [fqTable, id] of [
        ['ludy_projects.project_rfi_submittal', seededRfiId],
        ['ludy_projects.project_rfi_submittal_entry', seededEntryId],
      ] as const) {
        const seen = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1 AND id = $2`, [orgId, id]);
        expect(Number(seen.rows[0]?.n ?? -1), `private outsider reads 0 from ${fqTable}`).toBe(0);
      }

      await c.query('SAVEPOINT sp_out_rfi');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 4, 'RFI-OUT', 'rfi', 'Outsider', 'Desc', 'mep', 'internal', 'open', $3)`,
          [orgId, privateProjectId, outsider.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_out_rfi');

      await c.query('SAVEPOINT sp_out_entry');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal_entry
             (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
           VALUES ($1, $2, $3, 'question', 'Outsider entry', false, false, $4)`,
          [orgId, privateProjectId, seededRfiId, outsider.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_out_entry');

      expect((await c.query(`UPDATE ludy_projects.project_rfi_submittal SET title = 'outsider-edit' WHERE org_id = $1 AND id = $2`, [orgId, seededRfiId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2`, [orgId, seededRfiId])).rowCount).toBe(0);
      await c.query('ROLLBACK');
    });

    // Positive control: org admin can read and update private-project RFI
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(adminUser.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      const upd = await c.query(
        `UPDATE ludy_projects.project_rfi_submittal SET description = 'admin-ok' WHERE org_id = $1 AND id = $2`,
        [orgId, seededRfiId],
      );
      expect(upd.rowCount).toBe(1);
      await c.query('ROLLBACK');
    });
  });

  it('Pillar 4: deletes both Wave 45B tables cleanly via ludy_kernel.org_purge (including closed/voided items and portal_decision entries) with zero orphans', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 45B tables must land together').toBe(true);

    const purgeOwner = await createPerson('purge-owner-45b');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 45B')).orgId;
    const purgeProj = await exec<{ projectId: string }>(purgeOrgId, purgeOwner, 'projects.project.create', {
      name: 'Du an Purge 45B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    const openRfiId = randomUUID();
    const closedSubId = randomUUID();
    const voidRfiId = randomUUID();
    const drawingId = randomUUID();
    const milestoneId = randomUUID();
    const taskId = randomUUID();
    const dayMs = 24 * 60 * 60 * 1000;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES ($1, $2, $3, 'P45-101', 'Purge Linked Drawing', 'structural', 'active', false, $4)`,
        [purgeOrgId, drawingId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_milestone (org_id, id, project_id, name, sort_key, created_by)
         VALUES ($1, $2, $3, 'Purge Linked Milestone', 'a0', $4)`,
        [purgeOrgId, milestoneId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, created_by_id, status)
         VALUES ($1, $2, 'Purge Linked Task', 'human', 'user', $3, 'todo')`,
        [purgeOrgId, taskId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal
           (org_id, id, project_id, seq_no, code, kind, title, description, discipline,
            ball_in_court, status, portal_visible, portal_decision_allowed, drawing_id, milestone_id, task_id, created_by)
         VALUES
           ($1, $2, $3, 1, 'RFI-001', 'rfi', 'Open Purge RFI', 'Open item', 'structural', 'client', 'open', true, false, $4, $5, $6, $7),
           ($1, $8, $3, 2, 'SUB-001', 'submittal', 'Closed Purge Submittal', 'Closed item', 'interior', 'closed', 'closed', true, false, $4, NULL, NULL, $7),
           ($1, $9, $3, 3, 'RFI-002', 'rfi', 'Void Purge RFI', 'Void item', 'mep', 'closed', 'void', false, false, NULL, NULL, NULL, $7)`,
        [purgeOrgId, openRfiId, purgeProj.projectId, drawingId, milestoneId, taskId, purgeOwner.id, closedSubId, voidRfiId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal_entry
           (org_id, project_id, rfi_submittal_id, entry_kind, body, decision, portal_visible, tainted, actor_user_id, external_actor_name)
         VALUES
           ($1, $2, $3, 'question', 'Open question entry', NULL, true, false, $4, NULL),
           ($1, $2, $3, 'portal_decision', 'Client approved with comments', 'approved_with_comments', true, true, NULL, 'Client Director')`,
        [purgeOrgId, purgeProj.projectId, openRfiId, purgeOwner.id],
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
      reason: 'Wave 45B Step 0 invariant purge check',
    });
    expect(purgeOutcome.kind).toBe('purged');

    await admin(async (c) => {
      for (const fqTable of WAVE45B_TABLES) {
        const { rows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [purgeOrgId]);
        expect(Number(rows[0]?.n ?? -1), `${fqTable} has 0 remaining rows after org_purge`).toBe(0);
      }
    });
  });

  it('Pillar 5: enforces append-only entry immutability, closed/voided immutability, anti-GUC-spoof, template guard, agent isolation, and human-only command RBAC', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 45B tables must land together').toBe(true);

    const openRfiId = randomUUID();
    const closedRfiId = randomUUID();
    const voidRfiId = randomUUID();
    const openEntryId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal
           (org_id, id, project_id, seq_no, code, kind, title, description, discipline,
            ball_in_court, status, portal_visible, portal_decision_allowed, created_by)
         VALUES
           ($1, $2, $3, 301, 'RFI-IMM-301', 'rfi', 'Open RFI for entry immutability', 'Desc', 'structural', 'internal', 'open', false, false, $4),
           ($1, $5, $3, 302, 'SUB-IMM-302', 'submittal', 'Closed Submittal', 'Finalized', 'interior', 'closed', 'closed', true, false, $4),
           ($1, $6, $3, 303, 'RFI-IMM-303', 'rfi', 'Void RFI', 'Voided', 'mep', 'closed', 'void', false, false, $4)`,
        [orgId, openRfiId, orgProjectId, owner.id, closedRfiId, voidRfiId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal_entry
           (org_id, id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
         VALUES ($1, $2, $3, $4, 'clarification', 'Immutable audit entry', true, false, $5)`,
        [orgId, openEntryId, orgProjectId, openRfiId, owner.id],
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

        for (const fqTable of WAVE45B_TABLES) {
          const countRes = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${fqTable} WHERE org_id = $1`, [orgId]);
          expect(Number(countRes.rows[0]?.n ?? -1), `${label} reads 0 rows from ${fqTable}`).toBe(0);
        }

        await c.query('SAVEPOINT sp_agent_rfi');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_rfi_submittal
               (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
             VALUES ($1, $2, 399, 'RFI-AI-399', 'rfi', 'Agent RFI', 'Desc', 'structural', 'internal', 'open', $3)`,
            [orgId, orgProjectId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_rfi');

        await c.query('SAVEPOINT sp_agent_entry');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_rfi_submittal_entry
               (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id)
             VALUES ($1, $2, $3, 'question', 'Agent entry', false, false, $4)`,
            [orgId, orgProjectId, openRfiId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_entry');

        await c.query('ROLLBACK');
      }
    });

    // 2. Append-only entry immutability + closed/voided header immutability in tenant user context
    const immutCodes = new Set(['42501', '23514']);
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(owner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      for (const [label, sql, params] of [
        [
          'updating append-only entry in tenant context',
          `UPDATE ludy_projects.project_rfi_submittal_entry SET body = 'forged' WHERE org_id = $1 AND id = $2`,
          [orgId, openEntryId],
        ],
        [
          'deleting append-only entry in tenant context',
          `DELETE FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND id = $2`,
          [orgId, openEntryId],
        ],
        [
          'inserting entry onto closed parent RFI',
          `INSERT INTO ludy_projects.project_rfi_submittal_entry (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id) VALUES ($1, $2, $3, 'clarification', 'Late entry', false, false, $4)`,
          [orgId, orgProjectId, closedRfiId, owner.id],
        ],
        [
          'inserting entry onto void parent RFI',
          `INSERT INTO ludy_projects.project_rfi_submittal_entry (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id) VALUES ($1, $2, $3, 'clarification', 'Void entry', false, false, $4)`,
          [orgId, orgProjectId, voidRfiId, owner.id],
        ],
        [
          'mutating title on closed submittal',
          `UPDATE ludy_projects.project_rfi_submittal SET title = 'Tampered closed' WHERE org_id = $1 AND id = $2`,
          [orgId, closedRfiId],
        ],
        [
          'reopening closed submittal via raw UPDATE',
          `UPDATE ludy_projects.project_rfi_submittal SET status = 'open', ball_in_court = 'client', portal_decision_allowed = true WHERE org_id = $1 AND id = $2`,
          [orgId, closedRfiId],
        ],
        [
          'deleting closed submittal in user context',
          `DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2`,
          [orgId, closedRfiId],
        ],
        [
          'mutating title on void RFI',
          `UPDATE ludy_projects.project_rfi_submittal SET title = 'Tampered void' WHERE org_id = $1 AND id = $2`,
          [orgId, voidRfiId],
        ],
        [
          'deleting void RFI in user context',
          `DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2`,
          [orgId, voidRfiId],
        ],
      ] as const) {
        await c.query('SAVEPOINT sp_w45b_immut');
        let errCode: string | undefined;
        try {
          await c.query(sql, [...params]);
        } catch (err) {
          errCode = (err as { code?: string }).code;
        }
        await c.query('ROLLBACK TO SAVEPOINT sp_w45b_immut');
        expect(immutCodes.has(errCode ?? ''), `${label} must fail with 42501 or 23514 (got ${errCode ?? 'none'})`).toBe(true);
      }

      await c.query('ROLLBACK');
    });

    // 3. Even as admin/owner outside org_purge, UPDATE/DELETE on entries and spoofing ludy.org_purge CANNOT bypass immutability triggers
    await admin(async (c) => {
      await c.query('BEGIN');

      for (const [label, sql, params, spoofGuc] of [
        [
          'owner UPDATE on append-only entry',
          `UPDATE ludy_projects.project_rfi_submittal_entry SET body = 'owner-forged' WHERE org_id = $1 AND id = $2`,
          [orgId, openEntryId],
          false,
        ],
        [
          'owner DELETE on append-only entry with spoofed ludy.org_purge GUC',
          `DELETE FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND id = $2`,
          [orgId, openEntryId],
          true,
        ],
        [
          'owner DELETE on closed submittal with spoofed ludy.org_purge GUC',
          `DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2`,
          [orgId, closedRfiId],
          true,
        ],
      ] as const) {
        await c.query('SAVEPOINT sp_guc_bypass');
        let errCode: string | undefined;
        try {
          if (spoofGuc) {
            await c.query(`SELECT set_config('ludy.org_purge', $1, true)`, [orgId]);
          }
          await c.query(sql, [...params]);
        } catch (err) {
          errCode = (err as { code?: string }).code;
        }
        await c.query('ROLLBACK TO SAVEPOINT sp_guc_bypass');
        expect(['42501', '23514'], `${label} must be rejected with 42501 or 23514`).toContain(errCode);
      }

      await c.query('ROLLBACK');
    });

    // 4. Template project forbidden on project_rfi_submittal (23514)
    await admin(async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by)
           VALUES ($1, $2, 1, 'RFI-TPL-001', 'rfi', 'Template RFI', 'Desc', 'structural', 'internal', 'open', $3)`,
          [orgId, templateProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    // 5. Command-level RBAC and human-only write gate across canonical Wave 45B commands (plus any projects.rfi_submittal* commands)
    const allowedHumanRoles = new Set(['owner', 'admin', 'member']);
    const byName = new Map(projectsCommands.map((cmd) => [cmd.name, cmd]));
    const rfiCommands = projectsCommands.filter((cmd) => cmd.name.startsWith('projects.rfi_submittal.'));
    const namesToAudit = new Set<string>([...WAVE45B_COMMANDS, ...rfiCommands.map((cmd) => cmd.name)]);

    for (const cmdName of namesToAudit) {
      const def = byName.get(cmdName);
      expect(def, `${cmdName} must be registered in projectsCommands once Wave 45B tables exist`).toBeDefined();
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

  it('Pillar 6: enforces Client Portal visibility isolation via portal_link_open_v2 and portal_decision_allowed / OTP sign-off gates via portal_rfi_submittal_decide', async () => {
    if (!anyTablePresent) {
      expect(allTablesPresent).toBe(false);
      return;
    }
    expect(allTablesPresent, 'both Wave 45B tables must land together').toBe(true);

    const portalProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an Portal RFI 45B',
        visibility: 'org',
      })
    ).projectId;

    const rfiDecidableId = randomUUID();
    const rfiReadOnlyId = randomUUID();
    const rfiHiddenId = randomUUID();
    const rfiDraftId = randomUUID();
    const rfiVoidId = randomUUID();
    const rfiClosedId = randomUUID();
    const rfiSiblingId = randomUUID();
    const rfiOtherOrgId = randomUUID();

    const portalLinkId = randomUUID();
    const otpPortalLinkId = randomUUID();
    const tokenHash = 'e'.repeat(64);
    const otpTokenHash = '9'.repeat(64);
    const allowedEmail = 'client-approver@example.test';
    const revokedPortalLinkId = randomUUID();
    const expiredPortalLinkId = randomUUID();
    const revokedTokenHash = 'b'.repeat(64);
    const expiredTokenHash = 'd'.repeat(64);
    const rfiUnmaskedDraftId = randomUUID();
    let unmaskedDraftInserted = false;
    let allowedEmailHash = '';

    await admin(async (c) => {
      const hashRes = await c.query<{ h: string }>(`SELECT ludy_projects.portal_email_sha256($1::text) AS h`, [allowedEmail]);
      allowedEmailHash = hashRes.rows[0]!.h;

      await c.query(
        `INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
         VALUES ($1, $2, $3, 'Wave 45B RFI Portal', $4, now() + interval '7 days', $5)`,
        [orgId, portalLinkId, portalProjectId, tokenHash, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, allowed_emails, expires_at, created_by)
         VALUES ($1, $2, $3, 'Wave 45B OTP RFI Portal', $4, ARRAY[$5::text], now() + interval '7 days', $6)`,
        [orgId, otpPortalLinkId, portalProjectId, otpTokenHash, allowedEmail, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, revoked_at, created_by)
         VALUES ($1, $2, $3, 'Wave 45B Revoked RFI Portal', $4, now() + interval '7 days', now() - interval '1 hour', $5)`,
        [orgId, revokedPortalLinkId, portalProjectId, revokedTokenHash, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
         VALUES ($1, $2, $3, 'Wave 45B Expired RFI Portal', $4, now() - interval '1 hour', $5)`,
        [orgId, expiredPortalLinkId, portalProjectId, expiredTokenHash, owner.id],
      );

      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal
           (org_id, id, project_id, seq_no, code, kind, title, description, discipline,
            ball_in_court, status, portal_visible, portal_decision_allowed, created_by)
         VALUES
           ($1, $2, $3, 1, 'SUB-PORTAL-DECIDE', 'submittal', 'Facade Cladding Material Sample', 'Requires client sign-off', 'architectural', 'client', 'open', true, true, $4),
           ($1, $5, $3, 2, 'RFI-PORTAL-READONLY', 'rfi', 'Read-only Portal Clarification', 'Visible but sign-off disabled', 'structural', 'client', 'open', true, false, $4),
           ($1, $6, $3, 3, 'RFI-PORTAL-HIDDEN', 'rfi', 'Internal Hidden RFI', 'INTERNAL_SECRET_HIDDEN_RFI', 'mep', 'internal', 'open', false, false, $4),
           ($1, $7, $3, 4, 'RFI-PORTAL-DRAFT', 'rfi', 'Unpublished Draft RFI', 'INTERNAL_SECRET_DRAFT_RFI', 'mep', 'internal', 'draft', true, false, $4),
           ($1, $8, $3, 5, 'RFI-PORTAL-VOID', 'rfi', 'Voided Portal RFI', 'INTERNAL_SECRET_VOID_RFI', 'civil', 'closed', 'void', true, false, $4),
           ($1, $9, $3, 6, 'SUB-PORTAL-CLOSED', 'submittal', 'Closed Portal Submittal', 'Already finalized', 'interior', 'closed', 'closed', true, false, $4),
           ($1, $10, $11, 7, 'RFI-SIBLING-PROJ', 'rfi', 'Sibling Project RFI', 'INTERNAL_SECRET_SIBLING', 'structural', 'client', 'open', true, true, $4),
           ($12, $13, $14, 20, 'RFI-ORGB-PORTAL', 'rfi', 'Org B Portal RFI', 'INTERNAL_SECRET_ORGB', 'structural', 'client', 'open', true, true, $15)`,
        [
          orgId,
          rfiDecidableId,
          portalProjectId,
          owner.id,
          rfiReadOnlyId,
          rfiHiddenId,
          rfiDraftId,
          rfiVoidId,
          rfiClosedId,
          rfiSiblingId,
          orgProjectId,
          otherOrgId,
          rfiOtherOrgId,
          otherOrgProjectId,
          otherOrgOwner.id,
        ],
      );

      // Unmasked draft gate probe: either DB CHECK forbids draft + portal_decision_allowed = true (23514)
      // OR the row inserts and portal_rfi_submittal_decide must reject it explicitly below.
      try {
        await c.query(
          `INSERT INTO ludy_projects.project_rfi_submittal
             (org_id, id, project_id, seq_no, code, kind, title, description, discipline,
              ball_in_court, status, portal_visible, portal_decision_allowed, created_by)
           VALUES ($1, $2, $3, 8, 'RFI-PORTAL-DRAFT-DEC', 'rfi', 'Unmasked Draft RFI', 'INTERNAL_SECRET_DRAFT_DEC', 'mep', 'client', 'draft', true, true, $4)`,
          [orgId, rfiUnmaskedDraftId, portalProjectId, owner.id],
        );
        unmaskedDraftInserted = true;
      } catch (err) {
        expect((err as { code?: string }).code, 'draft + portal_decision_allowed=true may only fail with 23514').toBe('23514');
      }

      await c.query(
        `INSERT INTO ludy_projects.project_rfi_submittal_entry
           (org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id, external_actor_email_hash)
         VALUES
           ($1, $2, $3, 'question', 'PUBLIC_VISIBLE_ENTRY_TEXT', true, false, $4, $5),
           ($1, $2, $3, 'internal_note', 'INTERNAL_SECRET_NOTE_BODY', false, false, $4, NULL),
           ($1, $2, $3, 'clarification', 'INTERNAL_SECRET_HIDDEN_ENTRY', false, false, $4, NULL)`,
        [orgId, portalProjectId, rfiDecidableId, owner.id, VALID_EMAIL_HASH],
      );
    });

    // 1. portal_link_open_v2 exposes ONLY portal_visible = true non-draft non-void items and visible non-internal_note entries
    const page = await withRole(appUrl, async (c) => {
      const res = await c.query<{ page: Record<string, unknown> }>(
        `SELECT page FROM ludy_projects.portal_link_open_v2($1::text, NULL::text)`,
        [tokenHash],
      );
      return res.rows[0]?.page;
    });

    expect(page, 'portal_link_open_v2 must return a portal page payload').toBeDefined();
    const rfiSubmittals = page?.rfiSubmittals;
    expect(Array.isArray(rfiSubmittals), 'portal page.rfiSubmittals must be an array').toBe(true);
    // Visible non-draft non-void items: SUB-PORTAL-DECIDE, RFI-PORTAL-READONLY, SUB-PORTAL-CLOSED
    expect(rfiSubmittals, 'portal page.rfiSubmittals must contain exactly the 3 visible non-draft non-void items').toHaveLength(3);

    const rfiJson = JSON.stringify(rfiSubmittals);
    const fullPageJson = JSON.stringify(page);

    expect(rfiJson).toContain('SUB-PORTAL-DECIDE');
    expect(rfiJson).toContain('RFI-PORTAL-READONLY');
    expect(rfiJson).toContain('SUB-PORTAL-CLOSED');
    expect(rfiJson).toContain('PUBLIC_VISIBLE_ENTRY_TEXT');

    for (const forbidden of [
      'RFI-PORTAL-HIDDEN',
      rfiHiddenId,
      'RFI-PORTAL-DRAFT',
      rfiDraftId,
      'RFI-PORTAL-DRAFT-DEC',
      rfiUnmaskedDraftId,
      'RFI-PORTAL-VOID',
      rfiVoidId,
      'RFI-SIBLING-PROJ',
      rfiSiblingId,
      'RFI-ORGB-PORTAL',
      rfiOtherOrgId,
      'INTERNAL_SECRET_',
      VALID_EMAIL_HASH,
      'external_actor_email_hash',
      'externalActorEmailHash',
    ]) {
      expect(fullPageJson, `portal payload must NOT leak ${forbidden}`).not.toContain(forbidden);
    }

    const targetedIds = [
      rfiDecidableId,
      rfiReadOnlyId,
      rfiHiddenId,
      rfiDraftId,
      rfiVoidId,
      rfiClosedId,
      rfiSiblingId,
      rfiOtherOrgId,
      ...(unmaskedDraftInserted ? [rfiUnmaskedDraftId] : []),
    ];

    type HeaderSnap = {
      id: string;
      status: string;
      ball_in_court: string;
      decided_by_name: string | null;
      decided_at: string | null;
    };
    const snapshotHeaders = async (): Promise<HeaderSnap[]> =>
      admin(async (c) => {
        const { rows } = await c.query<HeaderSnap>(
          `SELECT id, status, ball_in_court, decided_by_name, decided_at::text AS decided_at
             FROM ludy_projects.project_rfi_submittal
            WHERE id = ANY($1::uuid[])
            ORDER BY id`,
          [targetedIds],
        );
        return rows;
      });

    const beforeRejectSnapshot = await snapshotHeaders();

    // 2. portal_rfi_submittal_decide rejects ineligible targets, revoked/expired links, and bad OTP with ZERO DB writes
    await withRole(appUrl, async (c) => {
      const rejectionCases: Array<readonly [string, string, string, string, string | null]> = [
        ['portal_decision_allowed = false', tokenHash, rfiReadOnlyId, 'approved', null],
        ['portal_visible = false', tokenHash, rfiHiddenId, 'approved', null],
        ['draft item', tokenHash, rfiDraftId, 'approved', null],
        ...(unmaskedDraftInserted
          ? [['unmasked draft item (portal_decision_allowed = true)', tokenHash, rfiUnmaskedDraftId, 'approved', null] as const]
          : []),
        ['void item', tokenHash, rfiVoidId, 'approved', null],
        ['closed item', tokenHash, rfiClosedId, 'approved', null],
        ['sibling project item', tokenHash, rfiSiblingId, 'approved', null],
        ['cross-org item', tokenHash, rfiOtherOrgId, 'approved', null],
        ['invalid decision value', tokenHash, rfiDecidableId, 'force_close', null],
        ['revoked portal link', revokedTokenHash, rfiDecidableId, 'approved', null],
        ['expired portal link', expiredTokenHash, rfiDecidableId, 'approved', null],
        ['missing OTP on allowed_emails portal link', otpTokenHash, rfiDecidableId, 'approved', null],
        ['wrong OTP hash on allowed_emails portal link', otpTokenHash, rfiDecidableId, 'approved', ALT_EMAIL_HASH],
      ];

      for (const [label, tok, targetId, decision, otpHash] of rejectionCases) {
        const res = await c.query<{ out: Record<string, unknown> | null }>(
          `SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, 'Client Reviewer', 'Decision note', $4, $4) AS out`,
          [tok, targetId, decision, otpHash],
        );
        const out = res.rows[0]?.out;
        const rejected = out === null || out.status === 'error';
        expect(rejected, `portal_rfi_submittal_decide must reject ${label}`).toBe(true);
      }
    });

    // Confirm zero header mutations AND zero portal_decision entries were written by any rejected call
    expect(await snapshotHeaders(), 'rejected portal_rfi_submittal_decide calls must not mutate any header').toEqual(beforeRejectSnapshot);
    await admin(async (c) => {
      const { rows } = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM ludy_projects.project_rfi_submittal_entry
          WHERE org_id IN ($1, $2) AND entry_kind = 'portal_decision'`,
        [orgId, otherOrgId],
      );
      expect(Number(rows[0]?.n ?? -1), 'rejected portal decisions must leave 0 portal_decision entries').toBe(0);
    });

    // 3. Positive control: eligible item with verified OTP succeeds and appends a tainted portal_decision entry
    const okDecision = await withRole(appUrl, async (c) => {
      const res = await c.query<{ out: Record<string, unknown> | null }>(
        `SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, 'approved_with_comments', 'Tran Minh Client', 'Approved subject to edge trim sample', $3, $3) AS out`,
        [otpTokenHash, rfiDecidableId, allowedEmailHash],
      );
      return res.rows[0]?.out;
    });
    expect(okDecision, 'eligible OTP-verified portal_rfi_submittal_decide must succeed').not.toBeNull();
    expect(okDecision?.status).not.toBe('error');

    let firstDecidedAt = '';
    await admin(async (c) => {
      const { rows: hdr } = await c.query<{
        status: string;
        ball_in_court: string;
        decided_by_name: string | null;
        decided_at: string | null;
      }>(
        `SELECT status, ball_in_court, decided_by_name, decided_at::text AS decided_at
           FROM ludy_projects.project_rfi_submittal
          WHERE org_id = $1 AND id = $2`,
        [orgId, rfiDecidableId],
      );
      expect(hdr[0]?.status).toBe('approved_with_comments');
      expect(hdr[0]?.ball_in_court).toBe('internal');
      expect(hdr[0]?.decided_by_name).toBe('Tran Minh Client');
      expect(hdr[0]?.decided_at).not.toBeNull();
      firstDecidedAt = hdr[0]?.decided_at ?? '';

      const { rows: entries } = await c.query<{
        entry_kind: string;
        decision: string | null;
        portal_visible: boolean;
        tainted: boolean;
        external_actor_name: string | null;
      }>(
        `SELECT entry_kind, decision, portal_visible, tainted, external_actor_name
           FROM ludy_projects.project_rfi_submittal_entry
          WHERE org_id = $1 AND rfi_submittal_id = $2 AND entry_kind = 'portal_decision'`,
        [orgId, rfiDecidableId],
      );
      expect(entries).toEqual([
        {
          entry_kind: 'portal_decision',
          decision: 'approved_with_comments',
          portal_visible: true,
          tainted: true,
          external_actor_name: 'Tran Minh Client',
        },
      ]);
    });

    // 4. Replay protection: a second portal_rfi_submittal_decide on an already-decided item (ball back to internal)
    // must be rejected without flipping status, overwriting decided_by_name / decided_at, or appending a second entry.
    const replayDecision = await withRole(appUrl, async (c) => {
      const res = await c.query<{ out: Record<string, unknown> | null }>(
        `SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, 'rejected', 'Replay Attacker', 'Flipping decision', $3, $3) AS out`,
        [otpTokenHash, rfiDecidableId, allowedEmailHash],
      );
      return res.rows[0]?.out;
    });
    const replayRejected = replayDecision === null || replayDecision.status === 'error';
    expect(replayRejected, 'replayed portal_rfi_submittal_decide on an already-decided item must be rejected').toBe(true);

    await admin(async (c) => {
      const { rows: hdrAfterReplay } = await c.query<{
        status: string;
        ball_in_court: string;
        decided_by_name: string | null;
        decided_at: string | null;
      }>(
        `SELECT status, ball_in_court, decided_by_name, decided_at::text AS decided_at
           FROM ludy_projects.project_rfi_submittal
          WHERE org_id = $1 AND id = $2`,
        [orgId, rfiDecidableId],
      );
      expect(hdrAfterReplay[0]).toEqual({
        status: 'approved_with_comments',
        ball_in_court: 'internal',
        decided_by_name: 'Tran Minh Client',
        decided_at: firstDecidedAt,
      });

      const { rows: entryCount } = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM ludy_projects.project_rfi_submittal_entry
          WHERE org_id = $1 AND rfi_submittal_id = $2 AND entry_kind = 'portal_decision'`,
        [orgId, rfiDecidableId],
      );
      expect(Number(entryCount[0]?.n ?? -1), 'replayed portal decision must leave exactly 1 portal_decision entry').toBe(1);
    });
  });
});
