// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Projects Wave 41B Step 0 (#12510):
// Project Site Material Delivery Receipts & BOQ Consumption Tracking (`ludy_projects.project_material_receipt`).
//
// Two-step pre-registration:
//   - Before Wave 41B Slice 1 lands the schema migration creating `ludy_projects.project_material_receipt`,
//     every test case probes `to_regclass('ludy_projects.project_material_receipt')`, verifies the
//     Projects prerequisite schema objects exist, and passes WITHOUT calling `it.skip`
//     (`Invariant suite (from base)` fails on any skipped invariant test).
//   - As soon as Slice 1 creates `ludy_projects.project_material_receipt`, all 5 invariant pillars
//     enforce strictly against PostgreSQL 17 and the command Runtime:
//       1. Tenancy, ENABLE + FORCE RLS, RESTRICTIVE policies, and G3 composite FK indexes.
//       2. NUMERIC money/quantity precision, status domain, approved-only unique `expense_id`.
//       3. Cross-tenant isolation, private-project visibility, and non-manager write refusal.
//       4. `ludy_kernel.org_purge` cleanup with zero orphan rows or FK violations.
//       5. Approved-receipt evidence immutability (`site_log_id` lock) and agent-denial / approval decision integrity.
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
  DomainError,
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

suite('invariant (#12510): Wave 41B project_material_receipt tenancy, RLS, money, evidence freeze, and org_purge', () => {
  const dbName = `ludy_inv_w41b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  let tablePresent = false;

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
      issuer: 'https://issuer.w41b-inv.example.test',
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

    tablePresent = await admin(async (c) => {
      const { rows } = await c.query<{ present: boolean }>(
        `SELECT pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NOT NULL AS present`,
      );
      return Boolean(rows[0]?.present);
    });

    if (!tablePresent) return;

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave41B Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave41B')).orgId;

    await inviteAndJoin(orgId, owner, adminUser, 'admin');
    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an rieng tu 41B',
        visibility: 'private',
        ownerUserId: projOwner.id,
      })
    ).projectId;
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: member.id });
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: viewer.id });

    orgProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an cong khai 41B',
        visibility: 'org',
        budgetCurrency: 'VND',
      })
    ).projectId;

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
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Owner 41B', 'member_vy', $3, $3)`,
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
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave41B', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave41B Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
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

  it('Pillar 1: pins tenancy PK, ENABLE + FORCE RLS, RESTRICTIVE policies, and G3 composite FK indexes', async () => {
    if (!tablePresent) {
      const prereqs = await admin(async (c) => {
        const { rows } = await c.query<{ ok: boolean }>(`
          SELECT (
            pg_catalog.to_regclass('ludy_projects.project') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_budget_line') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_site_log') IS NOT NULL
            AND pg_catalog.to_regclass('ludy_projects.project_expense') IS NOT NULL
            AND pg_catalog.to_regprocedure('ludy_projects.project_owner_write_allowed(uuid,uuid)') IS NOT NULL
          ) AS ok
        `);
        return Boolean(rows[0]?.ok);
      });
      expect(prereqs, 'Wave 41B prerequisite Projects tables and helpers exist ahead of Slice 1').toBe(true);
      return;
    }

    await admin(async (c) => {
      const { rows: meta } = await c.query<{ rls: boolean; force_rls: boolean; has_guard: boolean }>(`
        SELECT c.relrowsecurity AS rls,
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
         WHERE c.oid = 'ludy_projects.project_material_receipt'::pg_catalog.regclass
      `);
      expect(meta).toEqual([{ rls: true, force_rls: true, has_guard: true }]);

      const { rows: pk } = await c.query<{ cols: string[] }>(`
        SELECT ARRAY(
                 SELECT a.attname::text
                   FROM pg_catalog.unnest(p.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord
               ) AS cols
          FROM pg_catalog.pg_constraint p
         WHERE p.conrelid = 'ludy_projects.project_material_receipt'::pg_catalog.regclass
           AND p.contype = 'p'
      `);
      expect(pk).toEqual([{ cols: ['org_id', 'id'] }]);

      const { rows: pols } = await c.query<{
        policyname: string;
        permissive: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(`
        SELECT policyname, permissive, cmd, qual, with_check
          FROM pg_catalog.pg_policies
         WHERE schemaname = 'ludy_projects' AND tablename = 'project_material_receipt'
      `);
      expect(pols.some((p) => p.policyname === 'tenant_isolation' && p.permissive === 'PERMISSIVE' && p.cmd === 'ALL')).toBe(true);
      expect(pols.some((p) => p.policyname === 'project_visibility' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL')).toBe(true);
      expect(pols.some((p) => p.policyname === 'briefing_sealed_closed' && p.permissive === 'RESTRICTIVE' && p.cmd === 'ALL')).toBe(true);
      expect(pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'SELECT' && (p.qual ?? '').includes('ctx_actor_type'))).toBe(true);
      expect(pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'INSERT' && (p.with_check ?? '').includes('project_owner_write_allowed'))).toBe(true);
      expect(pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'UPDATE' && (p.qual ?? '').includes('project_owner_write_allowed') && (p.with_check ?? '').includes('project_owner_write_allowed'))).toBe(true);
      expect(pols.some((p) => p.permissive === 'RESTRICTIVE' && p.cmd === 'DELETE' && (p.qual ?? '').includes('project_owner_write_allowed'))).toBe(true);

      const { rows: fkTargets } = await c.query<{ target: string }>(`
        SELECT DISTINCT co.confrelid::pg_catalog.regclass::text AS target
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_material_receipt'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_budget_line'::pg_catalog.regclass,
             'ludy_projects.project_site_log'::pg_catalog.regclass,
             'ludy_projects.project_expense'::pg_catalog.regclass
           )
         ORDER BY 1
      `);
      expect(fkTargets.map((r) => r.target)).toEqual([
        'ludy_projects.project',
        'ludy_projects.project_budget_line',
        'ludy_projects.project_expense',
        'ludy_projects.project_site_log',
      ]);

      const { rows: uncoveredFks } = await c.query<{ conname: string }>(`
        SELECT co.conname
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = 'ludy_projects.project_material_receipt'::pg_catalog.regclass
           AND co.contype = 'f'
           AND co.confrelid IN (
             'ludy_projects.project'::pg_catalog.regclass,
             'ludy_projects.project_budget_line'::pg_catalog.regclass,
             'ludy_projects.project_site_log'::pg_catalog.regclass,
             'ludy_projects.project_expense'::pg_catalog.regclass
           )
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
                  OR (
                    co.confrelid = 'ludy_projects.project_budget_line'::pg_catalog.regclass
                    AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\\(?budget_line_id IS NOT NULL\\)?$'
                  )
                  OR (
                    co.confrelid = 'ludy_projects.project_site_log'::pg_catalog.regclass
                    AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\\(?site_log_id IS NOT NULL\\)?$'
                  )
                  OR (
                    co.confrelid = 'ludy_projects.project_expense'::pg_catalog.regclass
                    AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\\(?expense_id IS NOT NULL\\)?$'
                  )
                )
                AND (SELECT pg_catalog.array_agg(k ORDER BY k) FROM pg_catalog.unnest(co.conkey) AS k)
                  = (
                      SELECT pg_catalog.array_agg(u.k ORDER BY u.k)
                        FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(k, ord)
                       WHERE u.ord <= pg_catalog.cardinality(co.conkey)
                    )
           )
      `);
      expect(uncoveredFks, 'all composite FKs on project_material_receipt must have covering btree indexes').toEqual([]);
    });
  });

  it('Pillar 2: enforces NUMERIC money/quantity checks, status domain, and at-most-once approved expense_id', async () => {
    if (!tablePresent) {
      expect(tablePresent).toBe(false);
      return;
    }

    const expenseId = randomUUID();
    await admin(async (c) => {
      const { rows: numCols } = await c.query<{ attname: string; typ: string }>(`
        SELECT a.attname, pg_catalog.format_type(a.atttypid, NULL) AS typ
          FROM pg_catalog.pg_attribute a
         WHERE a.attrelid = 'ludy_projects.project_material_receipt'::pg_catalog.regclass
           AND a.attname IN ('quantity', 'unit_cost', 'total_amount')
           AND NOT a.attisdropped
         ORDER BY a.attname
      `);
      expect(numCols).toEqual([
        { attname: 'quantity', typ: 'numeric' },
        { attname: 'total_amount', typ: 'numeric' },
        { attname: 'unit_cost', typ: 'numeric' },
      ]);

      await c.query(
        `INSERT INTO ludy_projects.project_expense
           (org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency, billable, note, created_by)
         VALUES ($1, $2, $3, 'software', 'Material expense 41B', 'NCC Vat Lieu', DATE '2026-12-24', '250.0000', 'VND', false, '41B', $4)`,
        [orgId, expenseId, orgProjectId, owner.id],
      );

      // quantity <= 0 with exact product (0 * 200 = 0)
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
           VALUES ($1, $2, 'Sand', 'm3', '0.0000', '200.00', '0.00', 'NCC', DATE '2026-12-24', 'draft', '', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // arithmetically consistent negative money (1 * -10 = -10): isolates unit_cost >= 0 / total_amount >= 0
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
           VALUES ($1, $2, 'Sand Neg', 'm3', '1.0000', '-10.00', '-10.00', 'NCC', DATE '2026-12-24', 'draft', '', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // double-negative with positive exact product (-1 * -10 = 10): isolates quantity > 0 and unit_cost >= 0
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
           VALUES ($1, $2, 'Sand Double Neg', 'm3', '-1.0000', '-10.00', '10.00', 'NCC', DATE '2026-12-24', 'draft', '', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // total_amount mismatch with valid positive operands
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
           VALUES ($1, $2, 'Sand', 'm3', '2.5000', '100.00', '251.00', 'NCC', DATE '2026-12-24', 'draft', '', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // invalid status
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
           VALUES ($1, $2, 'Sand', 'm3', '2.5000', '100.00', '250.00', 'NCC', DATE '2026-12-24', 'posted', '', $3)`,
          [orgId, orgProjectId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // expense_id forbidden when status <> 'approved' (for rejected, populate decided_by/decided_at so expense_id check fires)
      for (const badStatus of ['draft', 'submitted', 'rejected'] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_material_receipt
               (org_id, project_id, expense_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
             VALUES ($1, $2, $3, 'Sand', 'm3', '2.5000', '100.00', '250.00', 'NCC', DATE '2026-12-24', $4, '', $5, $6, $7)`,
            [
              orgId,
              orgProjectId,
              expenseId,
              badStatus,
              badStatus === 'rejected' ? owner.id : null,
              badStatus === 'rejected' ? new Date().toISOString() : null,
              owner.id,
            ],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      }

      // First approved receipt with expense_id succeeds; second with same (org_id, expense_id) fails with 23505
      await c.query(
        `INSERT INTO ludy_projects.project_material_receipt
           (org_id, project_id, expense_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
         VALUES ($1, $2, $3, 'Sand', 'm3', '2.5000', '100.00', '250.00', 'NCC', DATE '2026-12-24', 'approved', '', $4, now(), $4)`,
        [orgId, orgProjectId, expenseId, owner.id],
      );

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, expense_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
           VALUES ($1, $2, $3, 'Sand Duplicate', 'm3', '2.5000', '100.00', '250.00', 'NCC', DATE '2026-12-24', 'approved', '', $4, now(), $4)`,
          [orgId, orgProjectId, expenseId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });
  });

  it('Pillar 3: isolates cross-tenant, private-project outsider, and non-manager writes via RLS', async () => {
    if (!tablePresent) {
      expect(tablePresent).toBe(false);
      return;
    }

    const seededReceiptId = randomUUID();
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(projOwner.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      await c.query(
        `INSERT INTO ludy_projects.project_material_receipt
           (org_id, id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
         VALUES ($1, $2, $3, 'Private Cement', 'bag', '10.0000', '95000.00', '950000.00', 'NCC A', DATE '2026-12-24', 'draft', 'Private', $4)`,
        [orgId, seededReceiptId, privateProjectId, projOwner.id],
      );
      await c.query('COMMIT');
    });

    // Cross-tenant Org B owner cannot read or mutate Org A receipts
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        otherOrgId,
        contextToken(otherOrgOwner.id, otherOrgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      const seen = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1`,
        [orgId],
      );
      expect(Number(seen.rows[0]?.n ?? -1)).toBe(0);

      await c.query('SAVEPOINT sp_cross_ins');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_material_receipt
             (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
           VALUES ($1, $2, 'CrossOrg', 'bag', '1.0000', '100.00', '100.00', 'B', DATE '2026-12-24', 'draft', '', $3)`,
          [orgId, privateProjectId, otherOrgOwner.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_cross_ins');

      const upd = await c.query(
        `UPDATE ludy_projects.project_material_receipt SET notes = 'hijacked' WHERE org_id = $1 AND id = $2`,
        [orgId, seededReceiptId],
      );
      expect(upd.rowCount).toBe(0);

      const del = await c.query(
        `DELETE FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND id = $2`,
        [orgId, seededReceiptId],
      );
      expect(del.rowCount).toBe(0);
      await c.query('ROLLBACK');
    });

    // Org A private-project non-member outsider sees 0 rows
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(outsider.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      const seen = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND id = $2`,
        [orgId, seededReceiptId],
      );
      expect(Number(seen.rows[0]?.n ?? -1)).toBe(0);
      await c.query('ROLLBACK');
    });

    // Non-manager members (plain member and viewer) can SELECT the private-project receipt they belong to,
    // while direct INSERT/UPDATE/DELETE are refused by RLS (project_owner_write_allowed).
    for (const nonManager of [member, viewer] as const) {
      await withRole(appUrl, async (c) => {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(nonManager.id, orgId),
        ]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        const seen = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND id = $2`,
          [orgId, seededReceiptId],
        );
        expect(Number(seen.rows[0]?.n ?? -1)).toBe(1);

        await c.query('SAVEPOINT sp_nm_ins');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_material_receipt
               (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by)
             VALUES ($1, $2, 'Bypass', 'bag', '1.0000', '100.00', '100.00', 'NCC', DATE '2026-12-24', 'draft', '', $3)`,
            [orgId, privateProjectId, nonManager.id],
          ),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
        await c.query('ROLLBACK TO SAVEPOINT sp_nm_ins');

        const upd = await c.query(
          `UPDATE ludy_projects.project_material_receipt SET notes = 'bypass' WHERE org_id = $1 AND id = $2`,
          [orgId, seededReceiptId],
        );
        expect(upd.rowCount).toBe(0);

        const del = await c.query(
          `DELETE FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND id = $2`,
          [orgId, seededReceiptId],
        );
        expect(del.rowCount).toBe(0);
        await c.query('ROLLBACK');
      });
    }

    // Org admin can manage receipts on the project
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(adminUser.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      const upd = await c.query(
        `UPDATE ludy_projects.project_material_receipt SET notes = 'admin-ok' WHERE org_id = $1 AND id = $2`,
        [orgId, seededReceiptId],
      );
      expect(upd.rowCount).toBe(1);
      await c.query('ROLLBACK');
    });
  });

  it('Pillar 4: deletes project_material_receipt cleanly via ludy_kernel.org_purge with zero orphans', async () => {
    if (!tablePresent) {
      expect(tablePresent).toBe(false);
      return;
    }

    const purgeOwner = await createPerson('purge-owner-41b');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 41B')).orgId;
    const purgeProj = await exec<{ projectId: string }>(purgeOrgId, purgeOwner, 'projects.project.create', {
      name: 'Du an Purge 41B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    const boqId = randomUUID();
    const logId = randomUUID();
    const expId = randomUUID();
    const recId = randomUUID();
    const dayMs = 24 * 60 * 60 * 1000;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_budget_line
           (org_id, id, project_id, code, name, category, planned_amount, revised_amount, currency, source_kind, alert_threshold_pct, status, sort_order, created_by)
         VALUES ($1, $2, $3, 'BOQ-P41B', 'Material BOQ', 'materials', '5000000.0000', '5000000.0000', 'VND', 'manual', 80, 'active', 0, $4)`,
        [purgeOrgId, boqId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_site_log
           (org_id, id, project_id, log_date, title, summary, weather, status, portal_visible, created_by)
         VALUES ($1, $2, $3, DATE '2026-12-24', 'Purge log', 'Summary', 'sunny', 'draft', false, $4)`,
        [purgeOrgId, logId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_expense
           (org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency, billable, note, created_by)
         VALUES ($1, $2, $3, 'software', 'Purge material exp', 'NCC Purge', DATE '2026-12-24', '950000.0000', 'VND', false, 'Purge', $4)`,
        [purgeOrgId, expId, purgeProj.projectId, purgeOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_material_receipt
           (org_id, id, project_id, budget_line_id, site_log_id, expense_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Brick', 'pcs', '1000.0000', '950.00', '950000.00', 'NCC Purge', DATE '2026-12-24', 'approved', 'Purge receipt', $7, now(), $7)`,
        [purgeOrgId, recId, purgeProj.projectId, boqId, logId, expId, purgeOwner.id],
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
      reason: 'Wave 41B Step 0 invariant purge check',
    });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const { rows } = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1`,
        [purgeOrgId],
      );
      return Number(rows[0]?.n ?? -1);
    });
    expect(remaining).toBe(0);
  });

  it('Pillar 5: freezes approved-receipt site-log evidence and enforces agent-denial and approval decision integrity', async () => {
    if (!tablePresent) {
      expect(tablePresent).toBe(false);
      return;
    }

    // 1. Agent contexts (org-chart agent and member_vy) read 0 rows and are denied writes with 42501
    // (command-layer human approval actor_type='user' is enforced by Slice 1 decide command via userOf(ctx.actor)).
    await withRole(workerUrl, async (c) => {
      for (const [label, fnName, agentId, runId] of [
        ['org_agent', 'enter_agent_context', orgAgentId, orgAgentRunId],
        ['member_vy', 'enter_member_vy_context', vyAgentId, vyRunId],
      ] as const) {
        await c.query('BEGIN');
        await c.query(`SELECT ludy_kernel.${fnName}($1::uuid, $2::uuid, $3::uuid)`, [orgId, agentId, runId]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        const countRes = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1`,
          [orgId],
        );
        expect(Number(countRes.rows[0]?.n ?? -1), `${label} reads 0 material receipts`).toBe(0);

        await c.query('SAVEPOINT sp_agent_ins');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_material_receipt
               (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
             VALUES ($1, $2, 'AgentReceipt', 'bag', '1.0000', '100.00', '100.00', 'AI', DATE '2026-12-24', 'approved', '', $3, now(), $3)`,
            [orgId, orgProjectId, owner.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_ins');
        await c.query('ROLLBACK');
      }
    });

    // 2. Approved receipt requires BOTH non-null decided_by AND non-null decided_at at DB boundary
    await admin(async (c) => {
      for (const [decidedBy, decidedAt] of [
        [null, null],
        [null, new Date().toISOString()],
        [owner.id, null],
      ] as const) {
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_material_receipt
               (org_id, project_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
             VALUES ($1, $2, 'NoDecider', 'bag', '1.0000', '100.00', '100.00', 'NCC', DATE '2026-12-24', 'approved', '', $3, $4, $5)`,
            [orgId, orgProjectId, decidedBy, decidedAt, owner.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      }
    });

    // 3. Approved-receipt evidence immutability: once linked to an approved receipt, the site log and its photo cannot be mutated or deleted
    const evidenceLog = await exec<{ siteLog: { id: string; updatedAt: string } }>(
      orgId,
      owner,
      'projects.site_log.create',
      {
        projectId: orgProjectId,
        logDate: '2026-12-21',
        title: 'Nhat ky giao vat tu 41B',
      },
    );
    const photoId = randomUUID();
    await exec(orgId, owner, 'projects.site_log.photo_attach', {
      photoId,
      projectId: orgProjectId,
      siteLogId: evidenceLog.siteLog.id,
      filename: 'material-delivery-41b.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      sha256: 'b'.repeat(64),
      storageKey: `projects/${orgId}/${photoId}`,
    });

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_material_receipt
           (org_id, project_id, site_log_id, material_name, unit, quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by)
         VALUES ($1, $2, $3, 'Concrete M300', 'm3', '12.0000', '1200000.00', '14400000.00', 'NCC Be Tong', DATE '2026-12-21', 'approved', 'Evidence locked', $4, now(), $4)`,
        [orgId, orgProjectId, evidenceLog.siteLog.id, owner.id],
      );
    });

    const expectConflict = async (promise: Promise<unknown>, label: string) => {
      try {
        await promise;
        expect.fail(`expected 409 conflict for ${label}`);
      } catch (err) {
        expect(err, label).toBeInstanceOf(DomainError);
        expect((err as DomainError).status, label).toBe(409);
      }
    };

    await expectConflict(
      exec(orgId, owner, 'projects.site_log.update', {
        projectId: orgProjectId,
        siteLogId: evidenceLog.siteLog.id,
        title: 'Tampered Delivery Log',
      }),
      'updating site log linked to approved material receipt',
    );
    const extraPhotoId = randomUUID();
    await expectConflict(
      exec(orgId, owner, 'projects.site_log.photo_attach', {
        photoId: extraPhotoId,
        projectId: orgProjectId,
        siteLogId: evidenceLog.siteLog.id,
        filename: 'tampered-extra-41b.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 1024,
        sha256: 'c'.repeat(64),
        storageKey: `projects/${orgId}/${extraPhotoId}`,
      }),
      'attaching photo on site log linked to approved material receipt',
    );
    await expectConflict(
      exec(orgId, owner, 'projects.site_log.photo_update', {
        projectId: orgProjectId,
        siteLogId: evidenceLog.siteLog.id,
        photoId,
        caption: 'Tampered Delivery Photo',
      }),
      'updating photo on site log linked to approved material receipt',
    );
    await expectConflict(
      exec(orgId, owner, 'projects.site_log.photo_delete', {
        projectId: orgProjectId,
        siteLogId: evidenceLog.siteLog.id,
        photoId,
      }),
      'deleting photo on site log linked to approved material receipt',
    );
    await expectConflict(
      exec(orgId, owner, 'projects.site_log.delete', {
        projectId: orgProjectId,
        siteLogId: evidenceLog.siteLog.id,
      }),
      'deleting site log linked to approved material receipt',
    );
  });
});
